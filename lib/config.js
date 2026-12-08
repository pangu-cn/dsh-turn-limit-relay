/**
 * Configuration defaults, validation, and state-directory resolution.
 *
 * The plugin intentionally ships no runtime dependencies: `cordis.patch.yml`
 * supplies a plain object and this module normalizes it. Unknown keys are
 * reported instead of being dropped silently.
 *
 * @module dsh-turn-limit-relay/config
 */
import os from 'node:os'
import path from 'node:path'

export const STATE_DIR_NAME = 'turn-limit-relay'

/** Default configuration; every key is also documented in `cordis.patch.yml`. */
export const DEFAULTS = {
  threshold: 70,
  cooldownMs: 10 * 60 * 1000,
  maxChainDepth: 3,
  reuseExistingSummary: true,
  useHostCompaction: true,
  localDigestFallback: true,
  digestMessageLimit: 12,
  digestCharBudget: 6000,
  excludeTitles: [],
  excludeSessionIds: [],
  excludeAgentPresets: [],
  excludeOrigins: ['subagent'],
  allowedModels: [],
  countSources: ['user'],
  startNewSession: true,
  cancelBeforeHandoff: true,
  cancelKeepInbox: true,
  linkParentSession: false,
  stateDir: '',
  persistDebounceMs: 250,
  dispatchDelayMs: 200,
  maxAttempts: 3,
  recoverOnStart: true,
  sessionIdPrefix: 'session',
  noticeTemplate: '本会话已达到 {threshold} 轮上限，工作已交接至新会话 {target}。',
  handoffHeaderTemplate: '[上一会话轮次上限交接 · 来源 {source}]',
}

const BOOLEAN_KEYS = new Set([
  'reuseExistingSummary',
  'useHostCompaction',
  'localDigestFallback',
  'startNewSession',
  'cancelBeforeHandoff',
  'cancelKeepInbox',
  'linkParentSession',
  'recoverOnStart',
])

const NUMBER_KEYS = new Set([
  'threshold',
  'cooldownMs',
  'maxChainDepth',
  'digestMessageLimit',
  'digestCharBudget',
  'persistDebounceMs',
  'dispatchDelayMs',
  'maxAttempts',
])

const STRING_LIST_KEYS = new Set([
  'excludeTitles',
  'excludeSessionIds',
  'excludeAgentPresets',
  'excludeOrigins',
  'allowedModels',
  'countSources',
])

const STRING_KEYS = new Set([
  'stateDir',
  'sessionIdPrefix',
  'noticeTemplate',
  'handoffHeaderTemplate',
])

const MINIMUMS = {
  threshold: 1,
  cooldownMs: 0,
  maxChainDepth: 0,
  digestMessageLimit: 1,
  digestCharBudget: 64,
  persistDebounceMs: 0,
  dispatchDelayMs: 0,
  maxAttempts: 1,
}

/**
 * Expand a leading `~` and resolve the directory that holds counters, state,
 * and cached handoff summaries.
 * @param stateDir - configured directory, or `''` for the profile default.
 * @param env - environment supplying `DSH_HOME`.
 * @param homedir - fallback home directory.
 * @returns the absolute state directory.
 */
export function resolveStateDir(stateDir, env = process.env, homedir = os.homedir) {
  const configured = typeof stateDir === 'string' ? stateDir.trim() : ''
  if (configured.length > 0) {
    if (configured === '~') return path.resolve(homedir())
    if (configured.startsWith('~/') || configured.startsWith('~\\')) {
      return path.resolve(path.join(homedir(), configured.slice(2)))
    }
    return path.resolve(configured)
  }
  const home = typeof env?.DSH_HOME === 'string' && env.DSH_HOME.length > 0
    ? env.DSH_HOME
    : path.join(homedir(), '.dsh')
  return path.resolve(path.join(home, STATE_DIR_NAME))
}

/**
 * Normalize one raw patch config into the complete, validated settings object.
 * @param raw - config from `cordis.patch.yml`; `undefined`/`null` mean defaults.
 * @param options - environment hooks, so tests can pin `DSH_HOME` and `homedir`.
 * @returns a frozen settings object.
 */
export function normalizeConfig(raw, options = {}) {
  const { env = process.env, homedir = os.homedir, warn = () => {} } = options
  const input = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const config = { ...DEFAULTS }

  for (const [key, value] of Object.entries(input)) {
    if (value === undefined || value === null) continue
    if (NUMBER_KEYS.has(key)) {
      const number = typeof value === 'number' ? value : Number(value)
      if (!Number.isFinite(number)) {
        warn(`config "${key}" is not a number; using ${String(DEFAULTS[key])}`)
        continue
      }
      const minimum = MINIMUMS[key] ?? 0
      config[key] = Math.max(minimum, Math.trunc(number))
      continue
    }
    if (BOOLEAN_KEYS.has(key)) {
      config[key] = value === true || value === 'true' || value === 1
      continue
    }
    if (STRING_LIST_KEYS.has(key)) {
      const list = Array.isArray(value) ? value : [value]
      config[key] = list.filter(item => typeof item === 'string' && item.length > 0)
      continue
    }
    if (STRING_KEYS.has(key)) {
      if (typeof value !== 'string') {
        warn(`config "${key}" is not a string; using the default`)
        continue
      }
      config[key] = value
      continue
    }
    warn(`unknown config key "${key}" (ignored)`)
  }

  if (config.threshold < 1) config.threshold = DEFAULTS.threshold
  if (config.sessionIdPrefix.length === 0) config.sessionIdPrefix = DEFAULTS.sessionIdPrefix
  if (config.countSources.length === 0) config.countSources = [...DEFAULTS.countSources]
  // Drop unparsable exclusions now, so the hot path can assume valid patterns.
  config.excludeTitles = config.excludeTitles.filter(source => compileMatchers([source], warn).length === 1)
  config.excludeSessionIds = config.excludeSessionIds.filter(source => compileMatchers([source], warn).length === 1)
  config.stateDir = resolveStateDir(config.stateDir, env, homedir)
  return Object.freeze(config)
}

/**
 * Compile one config list into regular expressions, reporting the invalid ones.
 * @param list - raw regular-expression sources.
 * @param warn - diagnostic sink.
 * @returns matchers in declaration order.
 */
export function compileMatchers(list, warn = () => {}) {
  const matchers = []
  for (const source of list ?? []) {
    try {
      matchers.push({ source, regex: new RegExp(source, 'u') })
    } catch (error) {
      warn(`invalid exclusion regular expression ${JSON.stringify(source)}: ${String(error)}`)
    }
  }
  return matchers
}
