/**
 * Acceptance tests for dsh-turn-limit-relay.
 *
 * Covers: the 69/70 boundary, single-shot handoff, summary reuse, cooldown
 * suppression, exclusion rules, relay-chain limit, host-compaction fallback,
 * crash-safe idempotency across restarts, and the cancel/whenIdle guard.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { compileModelAllowlist, describeRoute, isRouteAllowed, parseRouteEntry } from '../lib/allowlist.js'
import { evaluateRelay } from '../lib/relay.js'
import { normalizeConfig } from '../lib/config.js'
import {
  BOT_ID,
  OLD_ID,
  createClock,
  createFakeAgent,
  createFakeAgents,
  createFakeCtx,
  createFakeSession,
  createHarness,
  driveRound,
  driveRounds,
  noticeCount,
  reopenHarness,
} from './helpers.js'

/** Build a fake `sessionTitle` service from an id → title table. */
function titleService(table) {
  return {
    get(session) {
      const key = session?.id ?? session?.header?.id
      return { title: table.get(key) ?? '普通会话' }
    },
  }
}

/** One session wired into a fake agents service. */
function sessionHarness(options = {}) {
  const session = createFakeSession(options)
  const agent = createFakeAgent({ id: session.id, session, options: options.agentOptions ?? {} })
  const agents = createFakeAgents()
  agents.put(session.id, agent)
  return { session, agent, agents, ctx: createFakeCtx({ agents }) }
}

test('用例1：第 69 轮不触发，第 70 轮结束后触发一次且仅一次', async () => {
  const { session, agents, ctx } = sessionHarness({
    id: OLD_ID,
    cwd: 'C:\\work',
    agentPreset: 'default',
    requestHeader: { config: { provider: 'deepseek', model: 'deepseek-chat' } },
  })
  // 旧会话里已有一次压缩摘要：交接必须复用它，不再调用模型。
  session.push({
    type: 'compaction/summary',
    data: {
      compactionId: 'compaction-1',
      summary: [{ type: 'text', text: '早前压缩摘要：已完成迁移脚本，待补测试。' }],
      shadowedRange: { start: 0, end: 1 },
      shadowedSeqs: [],
      shadowedTokenCount: 120,
    },
  })
  const harness = await createHarness({ ctx, config: { threshold: 70 } })

  await driveRounds(harness, session, 69)
  assert.equal(agents.created.length, 0, '第 69 轮不得交接')
  assert.equal(harness.store.counterOf(OLD_ID).count, 69)
  assert.equal(noticeCount(session), 0)

  await driveRound(harness, session, { text: '第 70 轮' })

  // 新会话：恰好一个，沿用 cwd / preset / provider / model。
  assert.equal(agents.created.length, 1, '第 70 轮结束后必须且只交接一次')
  const created = agents.created[0]
  assert.match(created.id, /^session[0-9a-f-]{36}$/u, '新会话 ID 使用宿主前缀')
  assert.equal(created.meta.cwd, 'C:\\work')
  assert.equal(created.meta.agentPreset, 'default')
  assert.deepEqual(created.agentOptions, { provider: 'deepseek', model: 'deepseek-chat' })

  // 首条用户消息 = 来源标题 + 复用的摘要。
  const targetAgent = agents.get(created.id)
  assert.equal(targetAgent.followups.length, 1)
  const prompt = targetAgent.followups[0].content.map(block => block.text).join('\n')
  assert.ok(prompt.startsWith(`[上一会话轮次上限交接 · 来源 ${OLD_ID}]`), prompt)
  assert.match(prompt, /早前压缩摘要：已完成迁移脚本/)

  // 旧会话日志末尾出现可见交接说明。
  assert.equal(noticeCount(session), 1)
  const notice = session.appended.at(-1)
  assert.equal(notice.type, 'user/message')
  assert.equal(notice.opts.surfaceOp, 'append')
  assert.equal(notice.data.content[0].text, `本会话已达到 70 轮上限，工作已交接至新会话 ${created.id}。`)

  // 状态：已完成、深度 1、冷却已记录。
  const handoff = harness.store.handoffOf(OLD_ID)
  assert.equal(handoff.status, 'done')
  assert.equal(handoff.nextSessionId, created.id)
  assert.equal(handoff.summarySource, 'compaction-summary')
  assert.equal(harness.store.depthOf(created.id), 1)
  assert.ok(harness.store.cooldownOf('*') > 0)
  assert.equal(harness.store.pendingOf(OLD_ID), undefined)

  // 第 71 轮不得重复交接，也不得重复写说明。
  await driveRound(harness, session, { text: '第 71 轮' })
  assert.equal(agents.created.length, 1, '已交接会话不得再次触发')
  assert.equal(noticeCount(session), 1)

  // 计数器与交接状态在重启后仍在。
  const restarted = await reopenHarness(harness)
  assert.equal(restarted.store.counterOf(OLD_ID).count, 71)
  assert.equal(restarted.store.handoffOf(OLD_ID).status, 'done')
  assert.equal(restarted.store.counterOf(created.id).count, 0)
})

test('用例2：冷却期内不重复触发，冷却期过后才恢复接力', async () => {
  const clock = createClock()
  const first = sessionHarness({ id: OLD_ID })
  const secondSession = createFakeSession({ id: 'session-second' })
  const secondAgent = createFakeAgent({ id: secondSession.id, session: secondSession })
  first.agents.put(secondSession.id, secondAgent)

  const harness = await createHarness({
    ctx: first.ctx,
    now: clock.now,
    config: { threshold: 2, cooldownMs: 10 * 60 * 1000 },
  })

  await driveRounds(harness, first.session, 2)
  assert.equal(first.agents.created.length, 1, '第一个会话正常接力')
  const handoffAt = clock.now()

  // 冷却期内：第二个会话达到阈值也不得触发。
  await driveRounds(harness, secondSession, 2)
  assert.equal(first.agents.created.length, 1, '冷却期内不得再次交接')
  assert.equal(noticeCount(secondSession), 0)
  assert.equal(harness.store.pendingOf(secondSession.id), undefined)

  // 冷却期未满仍抑制。
  clock.set(handoffAt + 9 * 60 * 1000)
  await driveRound(harness, secondSession, { text: '仍然冷却中' })
  assert.equal(first.agents.created.length, 1)

  // 冷却期结束后，下一个 turn/end 恢复接力。
  clock.set(handoffAt + 10 * 60 * 1000 + 1)
  await driveRound(harness, secondSession, { text: '冷却结束' })
  assert.equal(first.agents.created.length, 2, '冷却期结束后恢复接力')
  assert.equal(harness.store.handoffOf(secondSession.id).status, 'done')
})

test('用例3：排除正则命中的会话不计数、不触发', async () => {
  const clock = createClock()
  const bot = sessionHarness({ id: BOT_ID })
  const subagentSession = createFakeSession({ id: 'session-child', origin: 'subagent' })
  const subagentAgent = createFakeAgent({ id: subagentSession.id, session: subagentSession })
  bot.agents.put(subagentSession.id, subagentAgent)

  const titles = new Map([[BOT_ID, 'bot-夜间任务']])
  const ctx = createFakeCtx({ agents: bot.agents, services: { sessionTitle: titleService(titles) } })
  const harness = await createHarness({
    ctx,
    now: clock.now,
    config: { threshold: 2, excludeTitles: ['^bot'], excludeOrigins: ['subagent'] },
  })

  await driveRounds(harness, bot.session, 5, { text: '自动巡检' })
  assert.equal(bot.agents.created.length, 0, '标题命中排除正则的会话不得触发')
  assert.equal(harness.store.counterOf(BOT_ID), undefined, '被排除的会话不计数')
  assert.equal(noticeCount(bot.session), 0)

  await driveRounds(harness, subagentSession, 5, { text: '子任务' })
  assert.equal(bot.agents.created.length, 0, 'origin=subagent 的会话默认排除')
  assert.equal(harness.store.counterOf(subagentSession.id), undefined)

  // 纯判定函数也可作为独立契约使用。
  const config = normalizeConfig({ stateDir: harness.dir, threshold: 2, excludeTitles: ['^bot'] })
  const base = { depth: 0, state: { handoffs: {}, cooldowns: {} }, config, now: clock.now() }
  assert.deepEqual(
    evaluateRelay({ ...base, sessionId: BOT_ID, count: 99, excluded: 'title' }),
    { allowed: false, reason: 'excluded', detail: 'title' },
  )
  assert.equal(evaluateRelay({ ...base, sessionId: OLD_ID, count: 2, excluded: null }).allowed, true)
})

test('边界：接力链超过 3 代停止自动接力', async () => {
  const deep = sessionHarness({ id: 'session-deep' })
  const harness = await createHarness({ ctx: deep.ctx, config: { threshold: 2, maxChainDepth: 3, cooldownMs: 0 } })

  // depth 3 的会话即使达到阈值也不再接力。
  await harness.store.setDepth(deep.session.id, 3)
  await harness.store.flushAll()
  await driveRounds(harness, deep.session, 3)
  assert.equal(deep.agents.created.length, 0, '接力链达到上限后必须停止')
  assert.equal(harness.store.handoffOf(deep.session.id), undefined)

  // depth 2 的会话仍可再接力一代。
  const upper = sessionHarness({ id: 'session-upper' })
  const harness2 = await createHarness({ ctx: upper.ctx, config: { threshold: 2, maxChainDepth: 3, cooldownMs: 0 } })
  await harness2.store.setDepth(upper.session.id, 2)
  await harness2.store.flushAll()
  await driveRounds(harness2, upper.session, 2)
  assert.equal(upper.agents.created.length, 1, 'depth 2 仍可接力到 depth 3')
  const nextId = harness2.store.handoffOf(upper.session.id).nextSessionId
  assert.ok(typeof nextId === 'string' && nextId.length > 0)
  assert.equal(harness2.store.depthOf(nextId), 3, '新会话 depth = 3')
})

test('边界：无现成摘要时调用宿主压缩能力（compactNow）生成交接摘要', async () => {
  const { session, agent, agents, ctx } = sessionHarness({ id: OLD_ID })
  const compactionCalls = []
  ctx.get = (serviceName) => (serviceName === 'compaction'
    ? {
      async compactNow(compactionAgent, signal) {
        compactionCalls.push({ agent: compactionAgent, hasSignal: signal instanceof AbortSignal })
        return {
          compactionId: 'compaction-2',
          summary: [{ type: 'text', text: '宿主压缩摘要：任务进行到第 3 步。' }],
          startSeq: 0,
          summarySeq: 0,
          endSeq: 0,
          shadowedRange: { start: 0, end: 0 },
          shadowedSeqs: [],
          shadowedTokenCount: 10,
        }
      },
    }
    : undefined)

  const harness = await createHarness({ ctx, config: { threshold: 2 } })
  await driveRounds(harness, session, 2)

  assert.equal(compactionCalls.length, 1, '应调用一次宿主压缩')
  assert.equal(compactionCalls[0].agent, agent, '压缩作用于旧 agent')
  assert.equal(compactionCalls[0].hasSignal, true)
  const created = agents.created[0]
  const prompt = agents.get(created.id).followups[0].content.map(block => block.text).join('\n')
  assert.match(prompt, /宿主压缩摘要：任务进行到第 3 步/)
  assert.equal(harness.store.handoffOf(OLD_ID).summarySource, 'host-compaction')
})

test('幂等：交接过程中崩溃后重启可恢复，且不重复创建会话', async () => {
  const agents = createFakeAgents()
  const oldSession = createFakeSession({ id: OLD_ID, cwd: 'C:\\work' })
  const oldAgent = createFakeAgent({ id: oldSession.id, session: oldSession })
  agents.put(oldSession.id, oldAgent)
  const nextId = 'session-target'
  const targetSession = createFakeSession({ id: nextId, cwd: 'C:\\work' })
  const targetAgent = createFakeAgent({ id: nextId, session: targetSession })
  agents.put(nextId, targetAgent)
  const ctx = createFakeCtx({ agents })

  const harness = await createHarness({ ctx, config: { threshold: 2 } })
  harness.relay.dispose()

  // 模拟“摘要已落盘 + 目标会话已创建，但还没注入、没写说明”就崩溃。
  await harness.store.writeSummary(oldSession.id, '崩溃前落盘的交接摘要：迁移脚本已完成 42%。')
  await harness.store.setHandoff(oldSession.id, {
    sourceSessionId: oldSession.id,
    nextSessionId: nextId,
    status: 'created',
    depth: 0,
    count: 2,
    threshold: 2,
    attempts: 0,
    createdAt: harness.now(),
    updatedAt: harness.now(),
  })
  await harness.store.flushAll()

  const restarted = await reopenHarness(harness)
  assert.equal(agents.created.length, 0, '恢复不得重复创建新会话')
  assert.equal(targetAgent.followups.length, 1, '恢复应补注入交接消息')
  assert.match(targetAgent.followups[0].content[0].text, /崩溃前落盘的交接摘要：迁移脚本已完成 42%/)
  assert.equal(noticeCount(oldSession), 1, '恢复应补写旧会话可见说明')
  assert.equal(restarted.store.handoffOf(oldSession.id).status, 'done')
  assert.equal(restarted.store.depthOf(nextId), 1)

  // 再重启一次：不重复注入、不重复写说明、不重复创建。
  const again = await reopenHarness(restarted)
  assert.equal(agents.created.length, 0)
  assert.equal(targetAgent.followups.length, 1)
  assert.equal(noticeCount(oldSession), 1)
  assert.equal(again.store.handoffOf(oldSession.id).status, 'done')
})

test('旧会话仍在跑 turn 时，交接前先 cancel 并等待 whenIdle', async () => {
  const { session, agent, agents, ctx } = sessionHarness({ id: OLD_ID })
  agent.status = 'running'
  const harness = await createHarness({ ctx, config: { threshold: 1, cancelKeepInbox: true } })

  await driveRound(harness, session, { text: '最后一轮' })

  assert.equal(agents.created.length, 1)
  assert.equal(agent.cancelled.length, 1, '必须 cancel 旧会话')
  assert.equal(agent.cancelled[0].cause.kind, 'hook')
  assert.equal(agent.cancelled[0].options.keepInbox, true)
  assert.equal(agent.idleWaits, 1, '必须等待 whenIdle')
})

test('白名单契约：完整 provider/model 精确匹配，不支持正则或通配符', () => {
  const warning = []
  const allowlist = compileModelAllowlist(['deepseek/deepseek-chat', 'openai/gpt-4o', 'mock/model-v2'], message => warning.push(message))
  assert.equal(allowlist.allowsAll, false)
  assert.deepEqual(allowlist.routes, ['deepseek/deepseek-chat', 'openai/gpt-4o', 'mock/model-v2'])
  // 精确命中（大小写不敏感）
  assert.equal(isRouteAllowed(allowlist, 'deepseek/deepseek-chat'), true)
  assert.equal(isRouteAllowed(allowlist, 'DEEPSEEK/DeepSeek-Chat'), true)
  // 只差一点也不能命中
  assert.equal(isRouteAllowed(allowlist, 'deepseek/deepseek-reasoner'), false)
  assert.equal(isRouteAllowed(allowlist, 'openai/gpt-4o-mini'), false)
  assert.equal(isRouteAllowed(allowlist, 'deepseek'), false)
  assert.equal(isRouteAllowed(allowlist, 'chat/deepseek'), false)
  assert.equal(isRouteAllowed(allowlist, 'deepseek/'), false)
  // 未知路由在配置了白名单时 fail-closed
  assert.equal(isRouteAllowed(allowlist, undefined), false)
  assert.equal(describeRoute('', 'm'), undefined)

  // 模型 id 自身含 "/"（本 profile 的真实形态）：只有第一个 "/" 是分隔符
  const multi = compileModelAllowlist(['magpie2/tokenrhythm/deepseek-v4.1-flash-1017'], () => {})
  assert.deepEqual(multi.routes, ['magpie2/tokenrhythm/deepseek-v4.1-flash-1017'])
  assert.deepEqual(parseRouteEntry('magpie2/tokenrhythm/deepseek-v4.1-flash-1017'), {
    provider: 'magpie2',
    model: 'tokenrhythm/deepseek-v4.1-flash-1017',
  })
  assert.equal(isRouteAllowed(multi, 'magpie2/tokenrhythm/deepseek-v4.1-flash-1017'), true)
  assert.equal(isRouteAllowed(multi, 'magpie2/tokenrhythm/glm-5.4'), false)
  assert.equal(isRouteAllowed(multi, 'magpie/tokenrhythm/deepseek-v4.1-flash-1017'), false)

  // 通配符 / provider-only / 空一半 一律忽略并告警（不会静默放宽；空项直接丢弃、不报警）
  const rejected = []
  const strict = compileModelAllowlist(['deepseek', 'deepseek/*', '*/gpt-4o', 'deepseek/', '/model', '', 'only/model'], message => rejected.push(message))
  assert.equal(strict.allowsAll, false)
  assert.deepEqual(strict.routes, ['only/model'])
  assert.equal(rejected.length, 5)

  // 全部非法 ⇒ 一个都不允许（fail-closed），而不是变成“不限制”
  const allBad = compileModelAllowlist(['deepseek', 'x/*'], () => {})
  assert.equal(allBad.allowsAll, false)
  assert.deepEqual(allBad.routes, [])
  assert.equal(isRouteAllowed(allBad, 'deepseek/deepseek-chat'), false)

  // 空数组 = 不限制
  assert.equal(isRouteAllowed(compileModelAllowlist([], () => {}), 'any/thing'), true)
  assert.equal(compileModelAllowlist([], () => {}).allowsAll, true)
})

test('白名单：只有 allowedModels 命中的会话才计数与交接', async () => {
  const clock = createClock()
  const allowed = sessionHarness({
    id: 'session-allowed',
    requestHeader: { config: { provider: 'deepseek', model: 'deepseek-chat' } },
  })
  const blockedSession = createFakeSession({
    id: 'session-blocked',
    requestHeader: { config: { provider: 'openai', model: 'gpt-4o' } },
  })
  const blockedAgent = createFakeAgent({ id: blockedSession.id, session: blockedSession })
  allowed.agents.put(blockedSession.id, blockedAgent)

  const harness = await createHarness({
    ctx: allowed.ctx,
    now: clock.now,
    config: { threshold: 2, cooldownMs: 0, allowedModels: ['deepseek/deepseek-chat'] },
  })

  // 命中白名单（完整路由）：正常计数并交接
  await driveRounds(harness, allowed.session, 2)
  assert.equal(allowed.agents.created.length, 1, '白名单内的模型应正常交接')
  assert.equal(harness.store.counterOf(allowed.session.id).count, 2)

  // 未命中（openai/gpt-4o）：不计数、不触发
  await driveRounds(harness, blockedSession, 5, { text: '白名单外模型' })
  assert.equal(allowed.agents.created.length, 1, '白名单外的模型不得触发交接')
  assert.equal(harness.store.counterOf(blockedSession.id), undefined, '白名单外的模型不计数')
  assert.equal(noticeCount(blockedSession), 0)
})

test('白名单：路由未知时 fail-closed（不计数、不交接）', async () => {
  const unknown = sessionHarness({ id: 'session-unknown' })
  const harness = await createHarness({
    ctx: unknown.ctx,
    config: { threshold: 1, cooldownMs: 0, allowedModels: ['deepseek/model-x'] },
  })

  await driveRounds(harness, unknown.session, 3, { text: '没有路由信息' })
  assert.equal(unknown.agents.created.length, 0, '未知路由在配置白名单时必须 fail-closed')
  assert.equal(harness.store.counterOf(unknown.session.id), undefined)
  assert.equal(noticeCount(unknown.session), 0)

  // 同一会话补上合法路由后即可正常工作
  unknown.session.requestHeader = () => ({ config: { provider: 'deepseek', model: 'model-x' } })
  await driveRounds(harness, unknown.session, 2, { text: '补上路由后' })
  assert.equal(unknown.agents.created.length, 1, '合法路由恢复后应接力')
})
