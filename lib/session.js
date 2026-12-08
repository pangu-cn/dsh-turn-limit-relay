/**
 * Session-log helpers: turn counting, compaction-summary reuse, deterministic
 * fallback digests, and the two message kinds this plugin appends.
 *
 * All reads go through the public `Session` surface
 * (`snapshotEvents()` / `append()`), never through internal fields.
 *
 * @module dsh-turn-limit-relay/session
 */
import { randomUUID } from 'node:crypto'

/** Source kind of the handoff prompt injected into the new session. */
export const RELAY_SOURCE_KIND = 'turn-limit-relay'

/** Source kind of the visible notice appended to the old session. */
export const RELAY_NOTICE_SOURCE_KIND = 'turn-limit-relay-notice'

/**
 * Whether one durable event is a genuine user turn.
 *
 * `MessageSourceMap.user = { kind: 'user' }`; the Web transport sends
 * `user-rpc`, whose `kind` is also `'user'`. Synthetic context
 * (`compact-checkpoint`, `model-selection`, goals, schedules, …) never counts.
 * @param event - candidate session event.
 * @param sources - accepted `source.kind` values.
 * @returns whether the event is one counted user message.
 */
export function isCountableUserMessage(event, sources) {
  if (event === null || typeof event !== 'object' || event.type !== 'user/message') return false
  const kind = event.data?.source?.kind
  return typeof kind === 'string' && sources.includes(kind)
}

/**
 * Read the committed event log through the public surface, tolerating a fake
 * session object in tests.
 * @param session - live session.
 * @returns the committed events, oldest first.
 */
export function readEvents(session) {
  if (session === null || typeof session !== 'object') return []
  if (typeof session.snapshotEvents === 'function') {
    try {
      const events = session.snapshotEvents()
      if (Array.isArray(events)) return events
    } catch {
      // A disposed or unreadable session contributes no history.
    }
  }
  return Array.isArray(session.events) ? session.events : []
}

/**
 * Fold the log into the number of counted user turns and the highest seen seq.
 * @param events - committed events oldest first.
 * @param sources - accepted `source.kind` values.
 * @returns `{ count, lastSeq }`; `lastSeq` is `-1` for an empty log.
 */
export function foldUserTurns(events, sources) {
  let count = 0
  let lastSeq = -1
  for (const event of events) {
    if (Number.isSafeInteger(event?.seq) && event.seq > lastSeq) lastSeq = event.seq
    if (isCountableUserMessage(event, sources)) count += 1
  }
  return { count, lastSeq }
}

/**
 * Concatenate the text blocks of one content array.
 * @param content - message content blocks.
 * @returns the joined text, or `''`.
 */
export function contentText(content) {
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    }
  }
  return parts.join('\n')
}

/**
 * Reuse the newest compaction summary already present in the log.
 *
 * The host records the summary twice: `compaction/summary` carries the model
 * output in `data.summary`, and a replacement `user/message` (source
 * `compact-checkpoint`) carries the framed checkpoint that entered the surface.
 * Reading the event avoids any extra model call.
 * @param session - live session.
 * @returns the summary text and its provenance, or `null`.
 */
export function findExistingSummary(session) {
  const events = readEvents(session)
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type !== 'compaction/summary') continue
    const text = contentText(event.data?.summary).trim()
    if (text.length > 0) {
      return {
        text,
        seq: event.seq,
        compactionId: event.data?.compactionId,
        shadowedTokenCount: event.data?.shadowedTokenCount,
      }
    }
  }
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type !== 'user/message' || event.data?.source?.kind !== 'compact-checkpoint') continue
    const text = contentText(event.data?.content).trim()
    if (text.length > 0) return { text, seq: event.seq, compactionId: event.data?.source?.compactionId }
  }
  return null
}

/**
 * Deterministic, model-free digest used when no compaction service exists.
 *
 * It is deliberately lossy and clearly labelled, so a human can tell a real
 * model summary from this fallback.
 * @param session - live session.
 * @param config - normalized settings (`digestMessageLimit`, `digestCharBudget`).
 * @returns the digest text.
 */
export function buildLocalDigest(session, config) {
  const events = readEvents(session)
  const turns = []
  for (const event of events) {
    if (event?.type === 'user/message' && event.data?.source?.kind === 'user') {
      const text = contentText(event.data?.content).trim()
      if (text.length > 0) turns.push({ role: '用户', text })
      continue
    }
    if (event?.type === 'assistant/message') {
      const text = contentText(event.data?.message?.content).trim()
      if (text.length > 0) turns.push({ role: '助手', text })
    }
  }
  const tail = turns.slice(-config.digestMessageLimit)
  const lines = [
    `# 会话 ${session?.id ?? '(unknown)'} 轮次上限交接（本地摘要）`,
    '',
    `> 宿主未提供可用压缩能力，以下为最近 ${tail.length} 条消息的确定性截断摘要，未调用模型。`,
    '',
  ]
  let budget = config.digestCharBudget
  for (const turn of tail) {
    if (budget <= 0) break
    const slice = turn.text.length > 400 ? `${turn.text.slice(0, 400)}…` : turn.text
    const clipped = slice.length > budget ? `${slice.slice(0, budget)}…` : slice
    budget -= clipped.length
    lines.push(`- **${turn.role}**：${clipped.replaceAll(/\s+/gu, ' ')}`)
  }
  if (turns.length > tail.length) lines.push('', `（更早的 ${turns.length - tail.length} 条消息已省略）`)
  return lines.join('\n')
}

/**
 * Build one identified user-role message for `session.append` / the agent inbox.
 * @param text - message body.
 * @param source - non-empty source record; its `kind` distinguishes plugin messages.
 * @returns a message accepted by the session log and the inbox.
 */
export function createRelayUserMessage(text, source) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: String(text) }],
    source,
  }
}

/**
 * Whether the new session already received this source session's handoff prompt.
 * @param session - candidate new session.
 * @param sourceSessionId - old session id recorded in the message source.
 * @returns whether the prompt is already present.
 */
export function hasHandoffMessage(session, sourceSessionId) {
  return readEvents(session).some(event => event?.type === 'user/message'
    && event.data?.source?.kind === RELAY_SOURCE_KIND
    && event.data?.source?.sourceSessionId === sourceSessionId)
}

/**
 * Whether the old session already carries the visible handoff notice.
 * @param session - old session.
 * @param nextId - new session id recorded in the notice source.
 * @returns whether the notice is already present.
 */
export function hasNotice(session, nextId) {
  return readEvents(session).some(event => event?.type === 'user/message'
    && event.data?.source?.kind === RELAY_NOTICE_SOURCE_KIND
    && event.data?.source?.nextSessionId === nextId)
}

/**
 * Fill `{placeholder}` slots in one template.
 * @param template - template text.
 * @param values - placeholder values.
 * @returns the rendered text.
 */
export function fillTemplate(template, values) {
  return String(template).replaceAll(/\{(\w+)\}/gu, (match, key) => (key in values ? String(values[key]) : match))
}

/**
 * Read the folded session title, when a title service is mounted.
 * @param ctx - plugin context.
 * @param session - session to describe.
 * @returns the title, or `undefined`.
 */
export function sessionTitleOf(ctx, session) {
  try {
    const titles = ctx?.get?.('sessionTitle')
    return titles?.get?.(session)?.title
  } catch {
    return undefined
  }
}
