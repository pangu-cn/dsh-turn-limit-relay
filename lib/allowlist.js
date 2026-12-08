/**
 * Model allowlist — complete `provider/model` routes only, no patterns.
 *
 * Every configured entry must be a full route written as `<provider>/<model>`
 * (for example `deepseek/deepseek-chat`). The first `/` separates the halves, so
 * a model id that itself contains slashes works:
 * `magpie2/tokenrhythm/deepseek-v4.1-flash-1017` = provider `magpie2` + model
 * `tokenrhythm/deepseek-v4.1-flash-1017`.
 * Entries are compared literally and case-insensitively. Regular expressions and
 * wildcards are intentionally NOT supported: a malformed entry (missing `/`, an
 * empty half, or any glob/regex metacharacter) is reported and ignored, so a typo
 * can never silently widen the allowlist.
 *
 * An empty list means "no restriction". A configured list is fail-closed: a
 * session whose route is unknown is not allowed.
 *
 * @module dsh-turn-limit-relay/allowlist
 */

/** Characters that would make an entry look like a pattern instead of a route. */
const PATTERN_CHARS = /[?*[\]()+^$|\\]/u

/**
 * Build the route label used for matching.
 * @param provider - route provider id.
 * @param model - route model id.
 * @returns `"provider/model"`, or `undefined` when either half is missing.
 */
export function describeRoute(provider, model) {
  if (typeof provider !== 'string' || provider.length === 0) return undefined
  if (typeof model !== 'string' || model.length === 0) return undefined
  return `${provider}/${model}`
}

/**
 * Parse one allowlist entry into its two halves.
 *
 * Only the FIRST `/` separates the halves: a model id may itself contain
 * slashes (for example `magpie2/tokenrhythm/deepseek-v4.1-flash-1017` has
 * provider `magpie2` and model `tokenrhythm/deepseek-v4.1-flash-1017`).
 * @param entry - raw `provider/model` text.
 * @returns the halves, or `undefined` when the entry is not a complete route.
 */
export function parseRouteEntry(entry) {
  if (typeof entry !== 'string') return undefined
  const source = entry.trim()
  if (source.length === 0) return undefined
  if (PATTERN_CHARS.test(source)) return undefined
  const slash = source.indexOf('/')
  if (slash <= 0 || slash === source.length - 1) return undefined
  const provider = source.slice(0, slash)
  const model = source.slice(slash + 1)
  if (provider.length === 0 || model.length === 0) return undefined
  return { provider, model }
}

/**
 * Compile the configured allowlist into literal routes.
 *
 * A non-empty configuration that yields no usable route (every entry malformed)
 * stays **fail-closed**: nothing is allowed, because silently allowing
 * everything after a typo would be worse than relaying nothing.
 * @param entries - `provider/model` strings.
 * @param warn - diagnostic sink for unusable entries.
 * @returns `{ allowsAll, routes }`; `routes` are lower-cased and de-duplicated.
 */
export function compileModelAllowlist(entries, warn = () => {}) {
  const declared = (Array.isArray(entries) ? entries : [])
    .filter(entry => typeof entry === 'string' && entry.trim().length > 0)
  const routes = []
  for (const entry of declared) {
    const source = entry.trim()
    if (PATTERN_CHARS.test(source)) {
      warn(`allowedModels 不支持正则或通配符，请写完整的 provider/model（已忽略 ${JSON.stringify(source)}）`)
      continue
    }
    const parsed = parseRouteEntry(source)
    if (parsed === undefined) {
      warn(`allowedModels 需要完整的 provider/model，例如 deepseek/deepseek-chat（已忽略 ${JSON.stringify(source)}）`)
      continue
    }
    routes.push(`${parsed.provider}/${parsed.model}`.toLowerCase())
  }
  return { allowsAll: declared.length === 0, routes: [...new Set(routes)] }
}

/**
 * Whether one route label is allowed by a compiled allowlist.
 * @param allowlist - result of {@link compileModelAllowlist}.
 * @param route - `"provider/model"` label, or `undefined` when unknown.
 * @returns `true` when allowed (always `true` for an empty allowlist).
 */
export function isRouteAllowed(allowlist, route) {
  if (allowlist === undefined || allowlist.allowsAll) return true
  if (typeof route !== 'string' || route.length === 0) return false
  return allowlist.routes.includes(route.toLowerCase())
}

/**
 * Render a compiled allowlist for logs and docs.
 * @param allowlist - compiled allowlist.
 * @returns a comma-separated summary.
 */
export function describeAllowlist(allowlist) {
  return allowlist.allowsAll ? '(unrestricted)' : allowlist.routes.join(', ')
}
