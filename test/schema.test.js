/**
 * The GUI settings form comes from `Config`; this suite proves the schema and
 * the runtime defaults agree, so what the user edits in Settings is exactly
 * what the plugin runs with.
 *
 * Skipped (not failed) when `@deepseek-ai/schemastery` is not installed, so the
 * rest of the suite still runs in a bare checkout.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { DEFAULTS, normalizeConfig } from '../lib/config.js'

async function loadSchema(t) {
  try {
    return await import('../lib/schema.js')
  } catch (error) {
    t.skip(`@deepseek-ai/schemastery 未安装，跳过表单 schema 检查：${String(error)}`)
    return undefined
  }
}

test('GUI：Config 表单覆盖全部字段且有说明文本', async (t) => {
  const loaded = await loadSchema(t)
  if (loaded === undefined) return
  const { Config } = loaded

  const json = Config.toJSON()
  const root = json.refs[json.uid]
  assert.equal(root.type, 'object')
  const fields = Object.keys(root.dict ?? {})
  assert.ok(fields.length >= 20, `表单字段过少：${fields.length}`)
  for (const key of ['threshold', 'allowedModels', 'cooldownMs', 'maxChainDepth', 'stateDir']) {
    assert.ok(fields.includes(key), `表单缺少字段 ${key}`)
  }
  // 每个字段都要有说明，否则 GUI 里只有裸字段名
  for (const field of fields) {
    const ref = json.refs[root.dict[field]]
    const target = ref.type === 'array' ? json.refs[ref.inner] : ref
    const description = ref.meta?.description ?? target.meta?.description
    assert.equal(typeof description, 'string', `字段 ${field} 缺少 description`)
    assert.ok(description.length > 0, `字段 ${field} 的 description 为空`)
  }
  // 白名单是字符串数组（完整 provider/model 由运行时精确校验）
  assert.equal(json.refs[root.dict.allowedModels].type, 'array')
  assert.equal(json.refs[json.refs[root.dict.allowedModels].inner].type, 'string')
})

test('GUI：表单默认值与运行时 DEFAULTS 一致', async (t) => {
  const loaded = await loadSchema(t)
  if (loaded === undefined) return
  const { Config } = loaded

  const applied = Config({})
  for (const key of ['threshold', 'cooldownMs', 'maxChainDepth', 'reuseExistingSummary', 'startNewSession', 'maxAttempts']) {
    assert.equal(applied[key], DEFAULTS[key], `字段 ${key} 的默认值与 DEFAULTS 不一致`)
  }
  assert.deepEqual(applied.allowedModels, DEFAULTS.allowedModels)
  assert.deepEqual(applied.excludeOrigins, DEFAULTS.excludeOrigins)
})

test('GUI：表单保存的值会被运行时规范化接受', async (t) => {
  const loaded = await loadSchema(t)
  if (loaded === undefined) return
  const { Config } = loaded

  const saved = Config({
    threshold: 7,
    allowedModels: ['DeepSeek/DeepSeek-Chat'],
    cooldownMs: 0,
    maxChainDepth: 1,
    excludeTitles: ['^bot'],
    startNewSession: false,
  })
  const warnings = []
  const config = normalizeConfig(saved, { warn: message => warnings.push(message) })
  assert.deepEqual(warnings, [])
  assert.equal(config.threshold, 7)
  assert.equal(config.cooldownMs, 0)
  assert.equal(config.maxChainDepth, 1)
  assert.equal(config.startNewSession, false)
  assert.deepEqual(config.allowedModels, ['DeepSeek/DeepSeek-Chat'])
  assert.deepEqual(config.excludeTitles, ['^bot'])
})
