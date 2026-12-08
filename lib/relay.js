/**
 * Turn-limit relay: count genuine user turns, and when a session reaches the
 * configured ceiling, hand the work over to a brand-new session.
 *
 * Flow (one handoff, resumable at every step):
 *   threshold reached on `turn/end`
 *     -> mark pending in state.json
 *     -> await the old agent's idle state (agent.cancel + agent.whenIdle)
 *     -> reuse `compaction/summary`, else ctx.compaction.compactNow, else a local digest
 *     -> persist the summary to summaries/<id>.md
 *     -> create the new session (ctx.agents.create, same cwd/route/agentPreset)
 *     -> inject `[上一会话轮次上限交接 · 来源 <old>]\n<summary>` as its first message
 *     -> append the visible notice to the old session log
 *     -> mark the handoff done, record depth/cooldown, clear pending
 *
 * Naming: `sourceId` is the session that reached the ceiling, `nextId` is the
 * session created for the handoff.
 *
 * @module dsh-turn-limit-relay/relay
 */
import { randomUUID } from 'node:crypto'
import { compileModelAllowlist, describeRoute, isRouteAllowed } from './allowlist.js'
import { compileMatchers } from './config.js'
import { GLOBAL_COOLDOWN_KEY } from './store.js'
import {
  RELAY_NOTICE_SOURCE_KIND,
  RELAY_SOURCE_KIND,
  buildLocalDigest,
  contentText,
  createRelayUserMessage,
  fillTemplate,
  findExistingSummary,
  foldUserTurns,
  hasHandoffMessage,
  hasNotice,
  isCountableUserMessage,
  readEvents,
  sessionTitleOf,
} from './session.js'

/** Upper bound for one host summarization call. */
const SUMMARY_TIMEOUT_MS = 120_000

/**
 * Decide whether one session may be relayed right now.
 *
 * Pure so the boundary rules (threshold, cooldown, chain depth, exclusions,
 * idempotency) are testable without a host.
 * @param input - observed session state.
 * @param input.sessionId - session identity.
 * @param input.count - counted user turns.
 * @param input.depth - relay-chain depth (0 = original conversation).
 * @param input.excluded - exclusion reason, or `null`.
 * @param input.state - persisted relay state document.
 * @param input.config - normalized settings.
 * @param input.now - current epoch milliseconds.
 * @returns the decision and its reason.
 */
export function evaluateRelay({ sessionId, count, depth = 0, excluded = null, state, config, now }) {
  if (typeof excluded === 'string' && excluded.length > 0) {
    return { allowed: false, reason: 'excluded', detail: excluded }
  }
  const handoff = state?.handoffs?.[sessionId]
  if (handoff !== undefined && handoff !== null) {
    if (handoff.status === 'done') return { allowed: false, reason: 'already-handed-off' }
    if (handoff.status === 'skipped') return { allowed: false, reason: 'skipped' }
    if (handoff.status === 'failed') return { allowed: false, reason: 'failed' }
  }
  if (!Number.isFinite(count) || count < config.threshold) {
    return { allowed: false, reason: 'below-threshold', detail: `${count}/${config.threshold}` }
  }
  if (depth >= config.maxChainDepth) {
    return { allowed: false, reason: 'chain-limit', detail: `${depth}/${config.maxChainDepth}` }
  }
  const sourceCooldown = Number(state?.cooldowns?.[sessionId]) || 0
  const globalCooldown = Number(state?.cooldowns?.[GLOBAL_COOLDOWN_KEY]) || 0
  const last = Math.max(sourceCooldown, globalCooldown)
  if (last > 0 && now - last < config.cooldownMs) {
    return { allowed: false, reason: 'cooldown', retryAt: last + config.cooldownMs }
  }
  return { allowed: true, reason: 'threshold' }
}

/** Sleep helper that keeps the event loop alive for the awaited duration. */
function sleep(ms) {
  return new Promise(resolve => { setTimeout(resolve, ms) })
}

/**
 * The relay runtime. It owns one `session/event` subscription, one serialized
 * work queue, and one in-flight guard per session.
 */
export class TurnLimitRelay {
  /**
   * @param options - runtime wiring.
   * @param options.ctx - host plugin context.
   * @param options.config - normalized settings.
   * @param options.store - durable state store.
   * @param options.now - clock injection for tests.
   * @param options.logger - Cordis logger (`info`/`warn`/`debug`).
   */
  constructor({ ctx, config, store, now = () => Date.now(), logger }) {
    this.ctx = ctx
    this.config = config
    this.store = store
    this.now = now
    this.logger = logger ?? ctx?.logger
    this.queue = Promise.resolve()
    this.disposers = []
    this.inflight = new Set()
    this.matchers = { titles: [], ids: [] }
    this.allowlist = compileModelAllowlist(config.allowedModels, message => this.warn(message))
    this.disposed = false
  }

  /** Subscribe to the durable session feed and start crash recovery. */
  start() {
    this.matchers.titles = compileMatchers(this.config.excludeTitles, message => this.warn(message))
    this.matchers.ids = compileMatchers(this.config.excludeSessionIds, message => this.warn(message))
    const off = this.ctx.on('session/event', (session, event) => this.onSessionEvent(session, event))
    if (typeof off === 'function') this.disposers.push(off)
    if (this.config.recoverOnStart) void this.enqueue(() => this.recover())
    return this
  }

  /** Unsubscribe and stop accepting work. */
  dispose() {
    this.disposed = true
    for (const off of this.disposers.splice(0)) {
      try {
        off()
      } catch (error) {
        this.warn(`failed to remove a session/event listener: ${String(error)}`)
      }
    }
  }

  /** Await every queued task and every pending state write. */
  async flush() {
    for (let guard = 0; guard < 500; guard += 1) {
      const tail = this.queue
      await tail
      await this.store.flushAll()
      if (tail === this.queue) return
    }
  }

  // -------------------------------------------------------------- event feed

  /**
   * Synchronous `session/event` handler: classify, then hand off to the queue so
   * the durable feed is never blocked by file or model work.
   * @param session - session that appended the event.
   * @param event - committed session event.
   */
  onSessionEvent(session, event) {
    if (this.disposed || session === undefined || event === undefined) return
    if (isCountableUserMessage(event, this.config.countSources)) {
      void this.enqueue(() => this.observeUserTurn(session, event))
      return
    }
    if (event.type === 'turn/end') void this.enqueue(() => this.afterTurn(session, event))
  }

  /** Increment one session's counter for one genuine user message. */
  async observeUserTurn(session, event) {
    await this.store.load()
    const sourceId = this.sessionIdOf(session)
    if (sourceId === undefined) return
    const excluded = this.exclusionReason(this.describe(session))
    if (excluded !== null) {
      this.debug(`session ${sourceId} is excluded (${excluded}); not counting`)
      return
    }
    const record = this.store.ensureCounter(sourceId, () => this.seedCounter(session))
    if (Number(record.lastSeq) >= event.seq) return
    record.count = (Number(record.count) || 0) + 1
    record.lastSeq = event.seq
    record.updatedAt = this.now()
    this.store.scheduleCountersSave()
  }

  /** After a finished turn, evaluate the ceiling and schedule the handoff. */
  async afterTurn(session, event) {
    await this.store.load()
    const sourceId = this.sessionIdOf(session)
    if (sourceId === undefined) return
    const excluded = this.exclusionReason(this.describe(session))
    if (excluded !== null) {
      // Excluded sessions are never counted, so they can never relay later.
      this.debug(`session ${sourceId} is excluded (${excluded}); not counting`)
      return
    }
    const record = this.store.ensureCounter(sourceId, () => this.seedCounter(session))
    if (Number(record.lastSeq) < event.seq) {
      // The live feed may start mid-session after a restart: resynchronize once
      // from the authoritative log instead of trusting a stale counter.
      const folded = foldUserTurns(readEvents(session), this.config.countSources)
      if (folded.count > (Number(record.count) || 0)) record.count = folded.count
      record.lastSeq = Math.max(Number(record.lastSeq) || -1, folded.lastSeq)
      this.store.scheduleCountersSave()
    }
    const depth = this.store.depthOf(sourceId)
    const decision = evaluateRelay({
      sessionId: sourceId,
      count: Number(record.count) || 0,
      depth,
      excluded,
      state: this.store.state,
      config: this.config,
      now: this.now(),
    })
    if (!decision.allowed) {
      if (decision.reason !== 'below-threshold') {
        this.debug(`session ${sourceId}: handoff suppressed (${decision.reason}${decision.detail === undefined ? '' : ` ${decision.detail}`})`)
      }
      return
    }
    await this.store.setPending(sourceId, {
      count: Number(record.count) || 0,
      depth,
      at: this.now(),
      reason: decision.reason,
    })
    this.info(`session ${sourceId} reached ${record.count}/${this.config.threshold} turns; handing over`)
    await this.dispatchHandoff(sourceId)
  }

  /** Wait for the turn to settle, then run the handoff. */
  async dispatchHandoff(sourceId) {
    if (this.config.dispatchDelayMs > 0) await sleep(this.config.dispatchDelayMs)
    await this.performHandoff(sourceId)
  }

  /** Run one handoff under an in-flight guard, recording failure state. */
  async performHandoff(sourceId) {
    if (this.inflight.has(sourceId)) return undefined
    this.inflight.add(sourceId)
    try {
      return await this.runHandoff(sourceId)
    } catch (error) {
      await this.failHandoff(sourceId, error)
      return undefined
    } finally {
      this.inflight.delete(sourceId)
    }
  }

  /**
   * Execute (or resume) one handoff. Every step is idempotent: the target id is
   * persisted before creation, the summary is cached on disk before use, and
   * both appended messages are detected before being written again.
   */
  async runHandoff(sourceId) {
    const agent = this.agentOf(sourceId)
    const session = agent?.session ?? this.sessionOf(sourceId)
    const existing = this.store.handoffOf(sourceId)
    if (existing?.status === 'done' || existing?.status === 'skipped') return existing

    const record = this.store.counterOf(sourceId)
    const depth = this.store.depthOf(sourceId)
    const nextId = typeof existing?.nextSessionId === 'string' && existing.nextSessionId.length > 0
      ? existing.nextSessionId
      : `${this.config.sessionIdPrefix}${randomUUID()}`
    const count = Number(record?.count) || Number(existing?.count) || 0
    const handoff = existing ?? {
      sourceSessionId: sourceId,
      nextSessionId: nextId,
      status: 'prepared',
      depth,
      count,
      threshold: this.config.threshold,
      attempts: 0,
      createdAt: this.now(),
      updatedAt: this.now(),
    }
    if (existing === undefined) await this.store.setHandoff(sourceId, handoff)

    // 0. Defense in depth: never open a session on a route the allowlist rejects.
    if (!this.allowlist.allowsAll) {
      const route = this.routeOf(session ?? agent?.session, agent)
      const label = describeRoute(route.provider, route.model)
      if (label !== undefined && !isRouteAllowed(this.allowlist, label)) {
        await this.store.patchHandoff(sourceId, { status: 'skipped', error: `model-not-whitelisted: ${label}` })
        await this.store.clearPending(sourceId)
        this.warn(`handoff for ${sourceId} skipped: model ${label} is not in allowedModels`)
        return this.store.handoffOf(sourceId)
      }
    }

    // 1. The old session must be idle before its log is summarized and appended.
    if (agent !== undefined) {
      if (this.config.cancelBeforeHandoff && agent.status !== 'idle') {
        try {
          agent.cancel({ kind: 'hook', reason: RELAY_SOURCE_KIND }, { keepInbox: this.config.cancelKeepInbox })
        } catch (error) {
          this.warn(`failed to cancel session ${sourceId}: ${String(error)}`)
        }
      }
      try {
        await agent.whenIdle()
      } catch (error) {
        this.warn(`session ${sourceId} did not settle before handoff: ${String(error)}`)
      }
    } else if (session === undefined) {
      throw new Error(`session ${sourceId} is neither live nor readable; cannot hand over`)
    }

    // 2. Reuse the cached summary, an existing compaction summary, or the host.
    let summaryText = await this.store.readSummary(sourceId)
    let summarySource = typeof existing?.summarySource === 'string' ? existing.summarySource : 'state-cache'
    if (summaryText === null || summaryText.length === 0) {
      const acquired = await this.acquireSummary({ session, agent, sourceId })
      summaryText = acquired.text
      summarySource = acquired.source
      await this.store.writeSummary(sourceId, summaryText)
      await this.store.patchHandoff(sourceId, { status: 'summarized', summarySource, summaryChars: summaryText.length })
    }

    // 3. Create the new session with the old session's cwd, route, and preset.
    let target = this.agentOf(nextId)
    if (target === undefined) {
      target = await this.createTarget({ sourceSession: session, sourceAgent: agent, sourceId, nextId })
      await this.store.patchHandoff(sourceId, { status: 'created' })
    } else {
      this.info(`adopting already-created target session ${nextId}`)
    }

    // 4. Inject the summary as the new session's first user message.
    if (target !== undefined && !hasHandoffMessage(target.session, sourceId)) {
      const header = fillTemplate(this.config.handoffHeaderTemplate, {
        source: sourceId,
        target: nextId,
        threshold: this.config.threshold,
      })
      const message = createRelayUserMessage(`${header}\n${summaryText}`, {
        kind: RELAY_SOURCE_KIND,
        sourceSessionId: sourceId,
        nextSessionId: nextId,
        depth: depth + 1,
        threshold: this.config.threshold,
      })
      if (this.config.startNewSession) target.followup(message)
      else target.inject(message)
      await this.store.patchHandoff(sourceId, { status: 'injected' })
      this.info(`injected the handoff summary into ${nextId}`)
    }

    // 5. Leave a visible notice at the end of the old session's log.
    const oldSession = session ?? this.sessionOf(sourceId)
    if (oldSession !== undefined && !hasNotice(oldSession, nextId)) {
      const notice = createRelayUserMessage(
        fillTemplate(this.config.noticeTemplate, {
          threshold: count || this.config.threshold,
          target: nextId,
          source: sourceId,
        }),
        { kind: RELAY_NOTICE_SOURCE_KIND, sourceSessionId: sourceId, nextSessionId: nextId },
      )
      oldSession.append('user/message', notice, { surfaceOp: 'append' })
      await this.flushSession(oldSession)
      await this.store.patchHandoff(sourceId, { status: 'notified' })
    }

    // 6. Finalize: depth, cooldown, pending, and a fresh counter for the target.
    const finishedAt = this.now()
    await this.store.finishHandoff(sourceId, {
      nextSessionId: nextId,
      summarySource,
      depth,
      count,
      finishedAt,
    })
    await this.store.setDepth(nextId, depth + 1)
    await this.store.setCounter(nextId, { count: 0, lastSeq: -1 })
    await this.store.setCooldown(sourceId, finishedAt)
    await this.store.setCooldown(GLOBAL_COOLDOWN_KEY, finishedAt)
    await this.store.clearPending(sourceId)
    await this.store.flushAll()
    this.info(`handoff complete: ${sourceId} -> ${nextId} (depth ${depth + 1}, summary via ${summarySource})`)
    return this.store.handoffOf(sourceId)
  }

  /** Record a failed attempt, retrying until `maxAttempts` is exhausted. */
  async failHandoff(sourceId, error) {
    const current = this.store.handoffOf(sourceId) ?? {}
    const attempts = (Number(current.attempts) || 0) + 1
    const fatal = attempts >= this.config.maxAttempts
    await this.store.patchHandoff(sourceId, {
      status: fatal ? 'failed' : 'prepared',
      attempts,
      error: String(error).slice(0, 2000),
    })
    if (fatal) await this.store.clearPending(sourceId)
    this.warn(`handoff for ${sourceId} failed (attempt ${attempts}/${this.config.maxAttempts}): ${String(error)}`)
  }

  /** Acquire a handoff summary without ever implementing compaction locally. */
  async acquireSummary({ session, agent, sourceId }) {
    if (this.config.reuseExistingSummary && session !== undefined) {
      const existing = findExistingSummary(session)
      if (existing !== null) {
        this.info(`reusing the existing compaction summary at seq ${existing.seq} for ${sourceId}`)
        return { text: existing.text, source: 'compaction-summary' }
      }
    }
    const compaction = this.ctx.get?.('compaction')
    if (this.config.useHostCompaction && compaction !== undefined && agent !== undefined) {
      try {
        const result = await compaction.compactNow(agent, AbortSignal.timeout(SUMMARY_TIMEOUT_MS))
        const text = contentText(result?.summary).trim()
        if (text.length > 0) return { text, source: 'host-compaction' }
        this.warn(`host compaction returned no summary for ${sourceId}`)
      } catch (error) {
        this.warn(`host compaction failed for ${sourceId}: ${String(error)}`)
      }
    }
    if (this.config.localDigestFallback && session !== undefined) {
      this.warn(`falling back to a local digest for ${sourceId} (no host summary available)`)
      return { text: buildLocalDigest(session, this.config), source: 'local-digest' }
    }
    return {
      text: fillTemplate('会话 {source} 已达到 {threshold} 轮用户对话上限，交接时未能生成摘要，请先向用户确认当前进度。', {
        source: sourceId,
        threshold: this.config.threshold,
      }),
      source: 'placeholder',
    }
  }

  /** Create the target agent/session, mirroring the host's own create path. */
  async createTarget({ sourceSession, sourceAgent, sourceId, nextId }) {
    const agents = this.ctx.agents
    if (agents === undefined || typeof agents.create !== 'function') {
      throw new Error('ctx.agents.create is unavailable; cannot create the handoff session')
    }
    const header = sourceSession?.header ?? {}
    const cwd = typeof header.cwd === 'string' && header.cwd.length > 0 ? header.cwd : undefined
    if (cwd === undefined) this.warn(`source session ${sourceId} has no cwd; the handoff session inherits none`)

    const presets = this.ctx.get?.('agentPresets')
    // The preset identity is carried over even when this composition mounts no
    // preset registry, so the new session records what it came from.
    let agentPreset = typeof header.agentPreset === 'string' && header.agentPreset.length > 0 ? header.agentPreset : undefined
    let setup
    if (presets !== undefined && typeof presets.resolve === 'function') {
      try {
        const resolved = await presets.resolve(agentPreset)
        if (typeof resolved?.id === 'string' && resolved.id.length > 0) {
          agentPreset = resolved.id
          if (typeof presets.mount === 'function') {
            setup = async (agentCtx) => { await presets.mount(agentCtx, agentPreset) }
          }
        }
      } catch (error) {
        this.warn(`failed to resolve an agent preset for ${nextId}: ${String(error)}`)
      }
    }

    const meta = {}
    if (cwd !== undefined) meta.cwd = cwd
    if (agentPreset !== undefined) meta.agentPreset = agentPreset
    if (this.config.linkParentSession) meta.parentSession = sourceId

    const options = { id: nextId }
    if (Object.keys(meta).length > 0) options.meta = meta
    const route = this.routeOf(sourceSession, sourceAgent)
    if (Object.keys(route).length > 0) options.agentOptions = route
    if (setup !== undefined) options.setup = setup

    try {
      const handle = await agents.create(options)
      return handle?.agent
    } catch (error) {
      const raced = this.agentOf(nextId)
      if (raced !== undefined) return raced
      throw error
    }
  }

  /** Derive the request route (provider/model/effort) of the old session. */
  routeOf(session, agent) {
    let config
    try {
      config = session?.requestHeader?.()?.config
    } catch {
      config = undefined
    }
    const options = agent?.options
    let fallback
    try {
      fallback = this.ctx.get?.('agentDefaultModel')?.currentSelection?.()
    } catch {
      fallback = undefined
    }
    const provider = config?.provider ?? options?.provider ?? fallback?.provider
    const model = config?.model ?? options?.model ?? fallback?.model
    if (typeof provider !== 'string' || provider.length === 0) return {}
    if (typeof model !== 'string' || model.length === 0) return {}
    const route = { provider, model }
    const reasoningEffort = config?.reasoningEffort ?? options?.reasoningEffort
    if (typeof reasoningEffort === 'string' && reasoningEffort.length > 0) route.reasoningEffort = reasoningEffort
    const maxTokens = config?.maxTokens ?? options?.maxTokens
    if (Number.isSafeInteger(maxTokens) && maxTokens > 0) route.maxTokens = maxTokens
    return route
  }

  /** Resume handoffs that were interrupted by a crash or a reload. */
  async recover() {
    await this.store.load()
    for (const sourceId of Object.keys(this.store.state.handoffs)) {
      const handoff = this.store.handoffOf(sourceId)
      if (handoff === undefined) continue
      if (handoff.status === 'done' || handoff.status === 'skipped' || handoff.status === 'failed') continue
      if (this.agentOf(sourceId) === undefined && this.sessionOf(sourceId) === undefined) {
        this.warn(`interrupted handoff for ${sourceId} stays pending: the source session is not live (it retries on its next turn/end)`)
        continue
      }
      this.info(`resuming interrupted handoff for ${sourceId} (status ${String(handoff.status)})`)
      await this.performHandoff(sourceId)
    }
  }

  // ---------------------------------------------------------------- helpers

  /** Fold the authoritative log into a fresh counter record. */
  seedCounter(session) {
    const folded = foldUserTurns(readEvents(session), this.config.countSources)
    return { count: folded.count, lastSeq: folded.lastSeq, updatedAt: this.now() }
  }

  /** Describe the exclusion-relevant metadata of one session. */
  describe(session) {
    const header = session?.header ?? {}
    const route = this.routeOf(session, this.agentOf(this.sessionIdOf(session)))
    return {
      sessionId: this.sessionIdOf(session),
      title: sessionTitleOf(this.ctx, session),
      provider: route.provider,
      model: route.model,
      route: describeRoute(route.provider, route.model),
      agentPreset: typeof header.agentPreset === 'string' ? header.agentPreset : undefined,
      origin: typeof header.origin === 'string' ? header.origin : undefined,
      delegationDepth: Number.isSafeInteger(header.delegationDepth) ? header.delegationDepth : 0,
    }
  }

  /** @returns the exclusion reason, or `null` when the session participates. */
  exclusionReason(meta) {
    if (typeof meta.title === 'string' && this.matchers.titles.some(matcher => matcher.regex.test(meta.title))) {
      return 'title'
    }
    if (typeof meta.sessionId === 'string' && this.matchers.ids.some(matcher => matcher.regex.test(meta.sessionId))) {
      return 'session-id'
    }
    if (typeof meta.agentPreset === 'string' && this.config.excludeAgentPresets.includes(meta.agentPreset)) {
      return 'agent-preset'
    }
    if (typeof meta.origin === 'string' && this.config.excludeOrigins.includes(meta.origin)) {
      return 'origin'
    }
    if (!this.allowlist.allowsAll && !isRouteAllowed(this.allowlist, meta.route)) {
      return 'model-not-whitelisted'
    }
    return null
  }

  sessionIdOf(session) {
    const value = session?.id ?? session?.header?.id
    return typeof value === 'string' && value.length > 0 ? value : undefined
  }

  agentOf(sessionId) {
    try {
      return this.ctx.agents?.get?.(sessionId)
    } catch {
      return undefined
    }
  }

  sessionOf(sessionId) {
    try {
      return this.ctx.get?.('sessions')?.get?.(sessionId)
    } catch {
      return undefined
    }
  }

  /** Push a session's buffered events to durable storage, when supported. */
  async flushSession(session) {
    try {
      const sessions = this.ctx.get?.('sessions')
      if (typeof sessions?.flush === 'function') await sessions.flush(session)
    } catch (error) {
      this.warn(`failed to flush the session log: ${String(error)}`)
    }
  }

  enqueue(task) {
    this.queue = this.queue
      .then(() => (this.disposed ? undefined : task()))
      .catch(error => this.warn(`relay task failed: ${String(error)}`))
    return this.queue
  }

  info(message) {
    const logger = this.logger
    if (typeof logger?.info === 'function') logger.info(`[turn-limit-relay] ${message}`)
    else if (typeof logger?.log === 'function') logger.log(`[turn-limit-relay] ${message}`)
  }

  debug(message) {
    const logger = this.logger
    if (typeof logger?.debug === 'function') logger.debug(`[turn-limit-relay] ${message}`)
  }

  warn(message) {
    const logger = this.logger
    if (typeof logger?.warn === 'function') logger.warn(`[turn-limit-relay] ${message}`)
    else if (typeof logger?.log === 'function') logger.log(`[turn-limit-relay] ${message}`)
  }
}
