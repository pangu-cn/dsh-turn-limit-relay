/**
 * Durable relay state: per-session turn counters, handoff state machine, chain
 * depth, cooldowns, and cached handoff summaries.
 *
 * Layout under `stateDir`:
 *   counters.json        { version, updatedAt, sessions: { <id>: { count, lastSeq, updatedAt } } }
 *   state.json           { version, updatedAt, cooldowns, depths, pending, handoffs }
 *   summaries/<id>.md    cached handoff summary (crash-recovery input)
 *
 * Every write is atomic (temp file + rename) and serialized through one chain,
 * so a crash can never leave a half-written JSON document behind.
 *
 * @module dsh-turn-limit-relay/store
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import path from 'node:path'

export const COUNTERS_VERSION = 1
export const STATE_VERSION = 1
export const GLOBAL_COOLDOWN_KEY = '*'

/** Keep any session id usable as a file name. */
function fileKey(id) {
  return String(id).replaceAll(/[^A-Za-z0-9._-]/gu, '_')
}

function emptyCounters() {
  return { version: COUNTERS_VERSION, updatedAt: 0, sessions: {} }
}

function emptyState() {
  return { version: STATE_VERSION, updatedAt: 0, cooldowns: {}, depths: {}, pending: {}, handoffs: {} }
}

/** One JSON document loaded from disk, or a fresh empty document. */
async function readJson(file, fallback, warn) {
  let text
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return fallback()
    warn(`failed to read ${file}: ${String(error)}`)
    return fallback()
  }
  try {
    const value = JSON.parse(text)
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('not a JSON object')
    return value
  } catch (error) {
    warn(`ignoring corrupt state file ${file}: ${String(error)}`)
    try {
      await rename(file, `${file}.corrupt-${Date.now()}`)
    } catch {
      // A corrupt file that cannot be moved aside is simply overwritten later.
    }
    return fallback()
  }
}

export class RelayStore {
  /**
   * @param options - state directory and persistence pacing.
   * @param options.dir - absolute state directory.
   * @param options.persistDebounceMs - counter write debounce (0 writes eagerly).
   * @param options.now - clock injection for tests.
   * @param options.warn - diagnostic sink.
   */
  constructor({ dir, persistDebounceMs = 250, now = () => Date.now(), warn = () => {} }) {
    this.dir = dir
    this.countersPath = path.join(dir, 'counters.json')
    this.statePath = path.join(dir, 'state.json')
    this.summaryDir = path.join(dir, 'summaries')
    this.counters = emptyCounters()
    this.state = emptyState()
    this.persistDebounceMs = persistDebounceMs
    this.now = now
    this.warn = warn
    this.loaded = null
    this.writeChain = Promise.resolve()
    this.counterTimer = null
    this.counterDirty = false
    this.disposed = false
    this.summaryCache = new Map()
  }

  /** Load both documents once; later calls share the same promise. */
  load() {
    this.loaded ??= (async () => {
      const [counters, state] = await Promise.all([
        readJson(this.countersPath, emptyCounters, this.warn),
        readJson(this.statePath, emptyState, this.warn),
      ])
      this.counters = {
        version: COUNTERS_VERSION,
        updatedAt: Number(counters.updatedAt) || 0,
        sessions: counters.sessions !== null && typeof counters.sessions === 'object' ? counters.sessions : {},
      }
      this.state = {
        version: STATE_VERSION,
        updatedAt: Number(state.updatedAt) || 0,
        cooldowns: state.cooldowns !== null && typeof state.cooldowns === 'object' ? state.cooldowns : {},
        depths: state.depths !== null && typeof state.depths === 'object' ? state.depths : {},
        pending: state.pending !== null && typeof state.pending === 'object' ? state.pending : {},
        handoffs: state.handoffs !== null && typeof state.handoffs === 'object' ? state.handoffs : {},
      }
      return { counters: this.counters, state: this.state }
    })()
    return this.loaded
  }

  // ---------------------------------------------------------------- counters

  /** @returns the persisted counter record for one session, if any. */
  counterOf(sessionId) {
    const record = this.counters.sessions[sessionId]
    return record !== undefined && typeof record === 'object' ? record : undefined
  }

  /**
   * Return the counter record, creating it from `seed` when absent.
   * @param sessionId - session identity.
   * @param seed - factory producing a fresh record (usually a log fold).
   * @returns the live record owned by this store.
   */
  ensureCounter(sessionId, seed) {
    let record = this.counterOf(sessionId)
    if (record === undefined) {
      record = seed()
      this.counters.sessions[sessionId] = record
      this.scheduleCountersSave()
    }
    return record
  }

  /** Replace one session's counter record. */
  setCounter(sessionId, record) {
    this.counters.sessions[sessionId] = { updatedAt: this.now(), ...record }
    this.scheduleCountersSave()
    return this.counters.sessions[sessionId]
  }

  /** Debounced `counters.json` write. */
  scheduleCountersSave() {
    this.counterDirty = true
    if (this.persistDebounceMs <= 0) {
      void this.flushCounters()
      return
    }
    if (this.counterTimer !== null || this.disposed) return
    this.counterTimer = setTimeout(() => {
      this.counterTimer = null
      void this.flushCounters()
    }, this.persistDebounceMs)
    this.counterTimer.unref?.()
  }

  /** Write `counters.json` now (no-op when nothing changed). */
  async flushCounters() {
    if (!this.counterDirty) return
    this.counterDirty = false
    this.counters.updatedAt = this.now()
    const snapshot = structuredClone(this.counters)
    await this.enqueue(() => this.writeJson(this.countersPath, snapshot))
  }

  // ------------------------------------------------------------------- state

  /** @returns the recorded handoff record for one source session. */
  handoffOf(sessionId) {
    const record = this.state.handoffs[sessionId]
    return record !== undefined && typeof record === 'object' ? record : undefined
  }

  /** Insert or replace one handoff record and persist the state document. */
  setHandoff(sessionId, record) {
    this.state.handoffs[sessionId] = record
    return this.saveState()
  }

  /** Merge a patch into one existing handoff record and persist it. */
  patchHandoff(sessionId, patch) {
    const current = this.handoffOf(sessionId)
    if (current === undefined) return Promise.resolve(undefined)
    this.state.handoffs[sessionId] = { ...current, ...patch, updatedAt: this.now() }
    return this.saveState()
  }

  /** Record the source session's successful handoff. */
  finishHandoff(sessionId, patch) {
    const current = this.handoffOf(sessionId) ?? { sourceSessionId: sessionId, createdAt: this.now() }
    this.state.handoffs[sessionId] = { ...current, ...patch, status: 'done', updatedAt: this.now() }
    return this.saveState()
  }

  /** Mark a session as awaiting handoff (survives restart). */
  setPending(sessionId, pending) {
    this.state.pending[sessionId] = pending
    return this.saveState()
  }

  /** Drop the pending marker for one session. */
  clearPending(sessionId) {
    if (this.state.pending[sessionId] === undefined) return Promise.resolve(undefined)
    delete this.state.pending[sessionId]
    return this.saveState()
  }

  /** @returns the pending marker for one session, if any. */
  pendingOf(sessionId) {
    const record = this.state.pending[sessionId]
    return record !== undefined && typeof record === 'object' ? record : undefined
  }

  /** Record the relay-chain depth of a session (0 = original conversation). */
  setDepth(sessionId, depth) {
    this.state.depths[sessionId] = depth
    return this.saveState()
  }

  /** @returns the relay-chain depth of a session (0 when unknown). */
  depthOf(sessionId) {
    const depth = this.state.depths[sessionId]
    return Number.isSafeInteger(depth) && depth >= 0 ? depth : 0
  }

  /** Record a cooldown timestamp under one key (a session id or the global key). */
  setCooldown(key, timestamp) {
    this.state.cooldowns[key] = timestamp
    return this.saveState()
  }

  /** @returns the last handoff timestamp for one key (0 when unknown). */
  cooldownOf(key) {
    const value = this.state.cooldowns[key]
    return Number.isFinite(value) ? value : 0
  }

  /** Write `state.json` now. */
  async saveState() {
    this.state.updatedAt = this.now()
    const snapshot = structuredClone(this.state)
    await this.enqueue(() => this.writeJson(this.statePath, snapshot))
  }

  // --------------------------------------------------------------- summaries

  /** Resolve the cached-summary path for one source session. */
  summaryPath(sessionId) {
    return path.join(this.summaryDir, `${fileKey(sessionId)}.md`)
  }

  /** Read a cached handoff summary, or `null`. */
  async readSummary(sessionId) {
    if (this.summaryCache.has(sessionId)) return this.summaryCache.get(sessionId)
    try {
      const text = await readFile(this.summaryPath(sessionId), 'utf8')
      const trimmed = text.trim()
      if (trimmed.length === 0) return null
      this.summaryCache.set(sessionId, trimmed)
      return trimmed
    } catch (error) {
      if (error?.code !== 'ENOENT') this.warn(`failed to read handoff summary for ${sessionId}: ${String(error)}`)
      return null
    }
  }

  /** Persist one handoff summary (crash-recovery input). */
  async writeSummary(sessionId, text) {
    const value = String(text ?? '')
    this.summaryCache.set(sessionId, value)
    await this.enqueue(async () => {
      await mkdir(this.summaryDir, { recursive: true })
      await this.writeText(this.summaryPath(sessionId), value)
    })
    return value
  }

  // -------------------------------------------------------------- life cycle

  /** Await every queued write, then flush any debounced counter write. */
  async flushAll() {
    await this.flushCounters()
    await this.writeChain
  }

  /** Clear timers and await pending writes. */
  async dispose() {
    this.disposed = true
    if (this.counterTimer !== null) {
      clearTimeout(this.counterTimer)
      this.counterTimer = null
    }
    await this.flushCounters()
    await this.writeChain
  }

  enqueue(task) {
    this.writeChain = this.writeChain.then(task).catch((error) => {
      this.warn(`state write failed: ${String(error)}`)
    })
    return this.writeChain
  }

  async writeJson(file, value) {
    await mkdir(this.dir, { recursive: true })
    await this.writeText(file, `${JSON.stringify(value, null, 2)}\n`)
  }

  async writeText(file, text) {
    const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
    await writeFile(temporary, text, 'utf8')
    await rename(temporary, file)
  }
}
