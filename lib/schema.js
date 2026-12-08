/**
 * The plugin's `Config` schema.
 *
 * Exporting this schema is what gives the plugin a **GUI settings form** in the
 * Harness Web UI without any client code: the Settings → Plugins page reads
 * every active row's Config schema through `ctx.settings.describe()` and renders
 * a form for it, and saving a field writes back into the profile's
 * `cordis.patch.yml` through `ctx.settings.mutate()`. Each `.description()`
 * below is the field help text shown in that form.
 *
 * `lib/config.js` remains the dependency-free runtime normalizer; defaults here
 * are sourced from it so the form and the runtime cannot drift apart.
 *
 * @module dsh-turn-limit-relay/schema
 */
import Schema from '@deepseek-ai/schemastery'
import { DEFAULTS } from './config.js'

/** One complete `provider/model` allowlist entry. */
const routeEntry = Schema.string().description('provider/model')

/**
 * @typedef {object} RelayConfig
 * @property {number} threshold - counted user turns that trigger the handoff.
 * @property {number} cooldownMs - global cooldown after one handoff.
 * @property {number} maxChainDepth - maximum consecutive relay generations.
 * @property {string[]} allowedModels - exact `provider/model` routes allowed to relay.
 * @property {boolean} reuseExistingSummary - reuse `compaction/summary` first.
 * @property {boolean} useHostCompaction - fall back to `ctx.compaction.compactNow`.
 * @property {boolean} localDigestFallback - deterministic digest when no host summary.
 * @property {string[]} excludeTitles - title regular expressions to exclude.
 * @property {string[]} excludeSessionIds - session id regular expressions to exclude.
 * @property {string[]} excludeAgentPresets - agent presets to exclude.
 * @property {string[]} excludeOrigins - session header origins to exclude.
 * @property {string[]} countSources - `source.kind` values counted as user turns.
 * @property {boolean} startNewSession - wake the new session immediately.
 * @property {boolean} cancelBeforeHandoff - cancel a running turn first.
 * @property {boolean} cancelKeepInbox - keep queued input when cancelling.
 * @property {boolean} linkParentSession - record the old session as the new one's parent.
 * @property {string} stateDir - state directory (empty means `$DSH_HOME/turn-limit-relay`).
 * @property {number} persistDebounceMs - counter write debounce.
 * @property {number} dispatchDelayMs - delay after `turn/end` before relaying.
 * @property {number} maxAttempts - per-handoff retry budget.
 * @property {boolean} recoverOnStart - resume interrupted handoffs on startup.
 * @property {string} sessionIdPrefix - new session id prefix.
 * @property {string} noticeTemplate - visible notice template for the old session.
 * @property {string} handoffHeaderTemplate - injected prompt header template.
 */

/** Renderable settings form; also the row's Config validator. */
export const Config = Schema.object({
  threshold: Schema.number()
    .step(1)
    .min(1)
    .max(100000)
    .default(DEFAULTS.threshold)
    .description('用户轮次阈值：累计这么多条真人用户消息后，在本轮结束时交接'),

  allowedModels: Schema.array(routeEntry)
    .default([...DEFAULTS.allowedModels])
    .description('模型白名单：只允许这些完整的 provider/model（精确匹配，不支持正则或通配符；模型 id 自身含 / 也可以，例如 magpie2/tokenrhythm/deepseek-v4.1-flash-1017；留空 = 不限制）'),

  cooldownMs: Schema.number()
    .step(1000)
    .min(0)
    .default(DEFAULTS.cooldownMs)
    .description('交接完成后的全局冷却时间（毫秒），冷却期内不再触发'),

  maxChainDepth: Schema.number()
    .step(1)
    .min(0)
    .max(100)
    .default(DEFAULTS.maxChainDepth)
    .description('接力链上限：最多连续接力几代（0 = 只允许第一代交接）'),

  excludeTitles: Schema.array(Schema.string())
    .default([...DEFAULTS.excludeTitles])
    .description('按会话标题排除的正则（命中则不计数、不交接），例如 ^\\s*(bot|cron)'),

  excludeSessionIds: Schema.array(Schema.string())
    .default([...DEFAULTS.excludeSessionIds])
    .description('按会话 ID 排除的正则'),

  excludeAgentPresets: Schema.array(Schema.string())
    .default([...DEFAULTS.excludeAgentPresets])
    .description('按 agent preset 精确排除'),

  excludeOrigins: Schema.array(Schema.string())
    .default([...DEFAULTS.excludeOrigins])
    .description('按会话来源排除；subagent 表示子代理会话'),

  countSources: Schema.array(Schema.string())
    .default([...DEFAULTS.countSources])
    .description('计入轮次的用户消息来源 kind（Web 输入为 user-rpc，其 kind 也是 user）'),

  reuseExistingSummary: Schema.boolean()
    .default(DEFAULTS.reuseExistingSummary)
    .description('优先复用旧会话已有的 compaction/summary，避免额外模型调用'),

  useHostCompaction: Schema.boolean()
    .default(DEFAULTS.useHostCompaction)
    .description('没有现成摘要时调用宿主压缩能力 compactNow 生成交接摘要'),

  localDigestFallback: Schema.boolean()
    .default(DEFAULTS.localDigestFallback)
    .description('宿主没有压缩服务时，生成不调用模型的确定性截断摘要'),

  startNewSession: Schema.boolean()
    .default(DEFAULTS.startNewSession)
    .description('开启：新会话立刻开始工作；关闭：只注入摘要，等用户下一句话'),

  cancelBeforeHandoff: Schema.boolean()
    .default(DEFAULTS.cancelBeforeHandoff)
    .description('交接前若旧会话仍在跑 turn，先取消再等待其空闲'),

  cancelKeepInbox: Schema.boolean()
    .default(DEFAULTS.cancelKeepInbox)
    .description('取消旧会话时保留其排队中的用户输入'),

  linkParentSession: Schema.boolean()
    .default(DEFAULTS.linkParentSession)
    .description('把新会话的 parentSession 字段指向旧会话（默认关闭，避免被当成子代理会话）'),

  stateDir: Schema.string()
    .default(DEFAULTS.stateDir)
    .description('状态目录；留空 = $DSH_HOME/turn-limit-relay（$DSH_HOME 缺省为 ~/.dsh）'),

  sessionIdPrefix: Schema.string()
    .default(DEFAULTS.sessionIdPrefix)
    .description('新会话 ID 前缀'),

  digestMessageLimit: Schema.number()
    .step(1)
    .min(1)
    .default(DEFAULTS.digestMessageLimit)
    .description('本地摘要最多取最近多少条消息'),

  digestCharBudget: Schema.number()
    .step(1)
    .min(64)
    .default(DEFAULTS.digestCharBudget)
    .description('本地摘要的字符预算'),

  persistDebounceMs: Schema.number()
    .step(50)
    .min(0)
    .default(DEFAULTS.persistDebounceMs)
    .description('计数落盘的 debounce（毫秒），0 = 立即写'),

  dispatchDelayMs: Schema.number()
    .step(50)
    .min(0)
    .default(DEFAULTS.dispatchDelayMs)
    .description('turn/end 之后延迟多久执行交接（毫秒）'),

  maxAttempts: Schema.number()
    .step(1)
    .min(1)
    .default(DEFAULTS.maxAttempts)
    .description('单次交接最大重试次数，超过后标记失败不再自动重试'),

  recoverOnStart: Schema.boolean()
    .default(DEFAULTS.recoverOnStart)
    .description('进程启动时恢复被中断的交接'),

  noticeTemplate: Schema.string()
    .default(DEFAULTS.noticeTemplate)
    .description('旧会话末尾的可见交接说明模板，占位符 {threshold} {target} {source}'),

  handoffHeaderTemplate: Schema.string()
    .default(DEFAULTS.handoffHeaderTemplate)
    .description('注入新会话首条消息的标题行模板，占位符 {source} {target} {threshold}'),
})
