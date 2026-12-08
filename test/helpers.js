/**
 * Test doubles for the host: a session log, an agent, the agents service, and a
 * plugin context with a manual `session/event` pump.
 */
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { normalizeConfig } from '../lib/config.js'
import { TurnLimitRelay } from '../lib/relay.js'
import { RelayStore } from '../lib/store.js'

export const OLD_ID = 'session-old'
export const BOT_ID = 'session-bot'

/** Mutable clock so cooldown tests do not sleep. */
export function createClock(start = Date.parse('2026-01-01T00:00:00Z')) {
  let current = start
  return {
    now: () => current,
    advance(ms) { current += ms },
    set(value) { current = value },
  }
}

/**
 * A session stand-in implementing the public surface this plugin uses:
 * `id`, `header`, `seq`, `snapshotEvents()`, `append()`, `requestHeader()`.
 */
export function createFakeSession({ id = OLD_ID, cwd = 'C:\\work', agentPreset, origin, delegationDepth, requestHeader, title } = {}) {
  const events = []
  let nextSeq = 0
  return {
    id,
    title,
    events,
    appended: [],
    nextTurn: 1,
    header: {
      version: 4,
      id,
      createdAt: 0,
      isSeeded: false,
      ...(cwd === undefined ? {} : { cwd }),
      ...(agentPreset === undefined ? {} : { agentPreset }),
      ...(origin === undefined ? {} : { origin }),
      ...(delegationDepth === undefined ? {} : { delegationDepth }),
    },
    get seq() { return nextSeq },
    snapshotEvents() { return [...events] },
    eventAt(seq) { return events.find(event => event.seq === seq) },
    requestHeader() { return requestHeader },
    /** Test-only: append one already-shaped event with the next seq. */
    push(event) {
      const node = { ...event, seq: nextSeq, time: 0 }
      nextSeq += 1
      events.push(node)
      return node
    },
    /** Host surface used by the plugin for the visible notice. */
    append(type, data, opts) {
      const node = { type, seq: nextSeq, time: 0, data, ...(opts?.surfaceOp === undefined ? {} : { surfaceOp: opts.surfaceOp }) }
      nextSeq += 1
      events.push(node)
      this.appended.push({ type, data, opts })
      return node
    },
  }
}

/** Minimal Agent: status, cancel, whenIdle, and the two inbox entry points. */
export function createFakeAgent({ id, session, status = 'idle', options = {} }) {
  const agent = {
    id,
    session,
    options,
    status,
    cancelled: [],
    idleWaits: 0,
    followups: [],
    injects: [],
    cancel(cause, cancelOptions) {
      agent.cancelled.push({ cause, options: cancelOptions })
      agent.status = 'idle'
    },
    async whenIdle() { agent.idleWaits += 1 },
    followup(message) {
      agent.followups.push(message)
      session.push({ type: 'user/message', surfaceOp: 'append', data: message })
    },
    inject(message) {
      agent.injects.push(message)
      session.push({ type: 'user/message', surfaceOp: 'append', data: message })
    },
  }
  return agent
}

/** Agents service double: records every `create()` call and publishes the agent. */
export function createFakeAgents() {
  const live = new Map()
  return {
    created: [],
    get(id) { return live.get(id) },
    put(id, agent) { live.set(id, agent); return agent },
    async create(options) {
      this.created.push(options)
      const session = createFakeSession({
        id: options.id,
        cwd: options.meta?.cwd,
        agentPreset: options.meta?.agentPreset,
        origin: options.meta?.origin,
      })
      const agent = createFakeAgent({ id: options.id, session, status: 'idle', options: options.agentOptions ?? {} })
      live.set(options.id, agent)
      return { agent, dispose: async () => { live.delete(options.id) } }
    },
  }
}

/** Plugin context double with a manual event pump and Cordis-style effects. */
export function createFakeCtx({ agents = createFakeAgents(), services = {} } = {}) {
  const listeners = new Map()
  const disposers = []
  const ctx = {
    agents,
    disposers,
    logger: { info() {}, warn() {}, debug() {} },
    get(serviceName) { return services[serviceName] },
    on(eventName, listener) {
      const list = listeners.get(eventName) ?? []
      list.push(listener)
      listeners.set(eventName, list)
      return () => {
        const current = listeners.get(eventName) ?? []
        const index = current.indexOf(listener)
        if (index >= 0) current.splice(index, 1)
      }
    },
    /** Cordis `ctx.effect(callback)`: run now, keep the returned disposer. */
    effect(callback) {
      const disposer = callback()
      if (typeof disposer === 'function') disposers.push(disposer)
      return disposer
    },
    /** Test-only: run every effect disposer, newest first. */
    disposeEffects() {
      for (const disposer of disposers.splice(0).reverse()) disposer()
    },
    emit(eventName, ...args) {
      for (const listener of [...(listeners.get(eventName) ?? [])]) listener(...args)
    },
    listenerCount(eventName) {
      return (listeners.get(eventName) ?? []).length
    },
  }
  return ctx
}

/** Mount a relay on a throwaway state directory. */
export async function createHarness({ config = {}, ctx, now = () => Date.now() } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'dsh-turn-limit-relay-'))
  const settings = normalizeConfig({
    stateDir: dir,
    dispatchDelayMs: 0,
    persistDebounceMs: 0,
    ...config,
  })
  const store = new RelayStore({ dir, persistDebounceMs: 0, now })
  const pluginCtx = ctx ?? createFakeCtx()
  const relay = new TurnLimitRelay({ ctx: pluginCtx, config: settings, store, now })
  relay.start()
  await relay.flush()
  return { dir, config: settings, store, ctx: pluginCtx, relay, now }
}

/** Re-mount against the same state directory (simulates a process restart). */
export async function reopenHarness(previous, { ctx = previous.ctx, now = previous.now } = {}) {
  previous.relay.dispose()
  const store = new RelayStore({ dir: previous.dir, persistDebounceMs: 0, now })
  const relay = new TurnLimitRelay({ ctx, config: previous.config, store, now })
  relay.start()
  await relay.flush()
  return { ...previous, ctx, store, relay, now }
}

/** Emit one genuine user turn followed by `turn/end`, then drain the relay. */
export async function driveRound(harness, session, { text = '继续', kind = 'user' } = {}) {
  const message = session.push({
    type: 'user/message',
    surfaceOp: 'append',
    data: {
      id: `message-${session.seq}`,
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind },
    },
  })
  harness.ctx.emit('session/event', session, message)
  const turn = session.nextTurn
  session.nextTurn += 1
  const end = session.push({ type: 'turn/end', data: { turn, reason: { kind: 'completed' } } })
  harness.ctx.emit('session/event', session, end)
  await harness.relay.flush()
  return { message, end }
}

/** Drive `count` rounds. */
export async function driveRounds(harness, session, count, options = {}) {
  for (let index = 0; index < count; index += 1) {
    await driveRound(harness, session, { ...options, text: `${options.text ?? '继续'} #${index + 1}` })
  }
}

/** Count the visible handoff notices in one session log. */
export function noticeCount(session) {
  return session.events.filter(event => event.type === 'user/message'
    && event.data?.source?.kind === 'turn-limit-relay-notice').length
}
