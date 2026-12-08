/**
 * dsh-turn-limit-relay — hand a conversation over to a fresh session when it
 * reaches a user-turn ceiling.
 *
 * The plugin observes the durable `session/event` feed (the host's only public
 * hook that reports both `user/message` milestones and `turn/end`), counts
 * genuine user turns per session, and relays at the configured threshold.
 *
 * @module dsh-turn-limit-relay
 */
import { compileModelAllowlist, describeAllowlist } from './lib/allowlist.js'
import { normalizeConfig } from './lib/config.js'
import { TurnLimitRelay } from './lib/relay.js'
import { RelayStore } from './lib/store.js'

export const name = 'dsh-turn-limit-relay'

/** Version marker in the mount log, so a reload is observable in `dsh-*.log`. */
export const PLUGIN_VERSION = '1.1.0'

/** Agent creation is the only mandatory service; the rest are read through `ctx.get`. */
export const inject = ['agents']

/**
 * The form schema shown on Settings → Plugins for this row (`ctx.settings`
 * renders and persists it), so the plugin is configurable without editing
 * `cordis.patch.yml` by hand.
 */
export { Config } from './lib/schema.js'

/**
 * Mount the relay for one profile.
 * @param ctx - plugin context.
 * @param config - raw `cordis.patch.yml` config; normalized here.
 */
export function apply(ctx, config) {
  const warn = message => {
    try {
      if (typeof ctx.logger?.warn === 'function') ctx.logger.warn(`[turn-limit-relay] ${message}`)
      else if (typeof ctx.logger?.info === 'function') ctx.logger.info(`[turn-limit-relay] ${message}`)
    } catch {
      // Diagnostics must never break plugin activation.
    }
  }
  const settings = normalizeConfig(config, { warn })
  const store = new RelayStore({ dir: settings.stateDir, persistDebounceMs: settings.persistDebounceMs, warn })
  const relay = new TurnLimitRelay({ ctx, config: settings, store })

  ctx.effect(() => () => {
    relay.dispose()
    void store.dispose()
  }, 'turn-limit-relay')

  relay.start()
  const models = describeAllowlist(compileModelAllowlist(settings.allowedModels, warn))
  ctx.logger?.info?.(`[turn-limit-relay] mounted (v${PLUGIN_VERSION}): threshold=${settings.threshold} cooldownMs=${settings.cooldownMs} maxChainDepth=${settings.maxChainDepth} models=${models} stateDir=${settings.stateDir}`)
}
