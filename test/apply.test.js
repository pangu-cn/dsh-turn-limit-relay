/**
 * Entry-point test: `apply()` mounts one `session/event` subscription, relays a
 * finished turn, and unloads cleanly through its Cordis effect.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { apply, inject, name } from '../index.js'
import { createFakeAgent, createFakeAgents, createFakeCtx, createFakeSession } from './helpers.js'

test('index.js：apply 挂载 → 阈值触发交接 → 卸载', async () => {
  assert.equal(name, 'dsh-turn-limit-relay')
  assert.deepEqual(inject, ['agents'])

  const agents = createFakeAgents()
  const session = createFakeSession({ id: 'old-session', cwd: 'C:\\work' })
  const agent = createFakeAgent({ id: 'old-session', session })
  agents.put('old-session', agent)
  const ctx = createFakeCtx({ agents })
  const dir = await mkdtemp(path.join(tmpdir(), 'dsh-turn-limit-relay-apply-'))

  apply(ctx, { stateDir: dir, threshold: 1, dispatchDelayMs: 0, persistDebounceMs: 0 })
  assert.equal(ctx.listenerCount('session/event'), 1, '必须订阅会话事件流')
  assert.equal(ctx.disposers.length, 1, '必须注册一个 Cordis effect 用于卸载')

  const message = session.push({
    type: 'user/message',
    surfaceOp: 'append',
    data: { id: 'message-1', role: 'user', content: [{ type: 'text', text: '开始' }], source: { kind: 'user' } },
  })
  ctx.emit('session/event', session, message)
  const end = session.push({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  ctx.emit('session/event', session, end)

  for (let attempt = 0; attempt < 300 && agents.created.length === 0; attempt += 1) {
    await new Promise(resolve => { setTimeout(resolve, 10) })
  }
  assert.equal(agents.created.length, 1, '阈值到达后应创建新会话')
  assert.equal(agents.created[0].meta.cwd, 'C:\\work', '新会话沿用旧会话 cwd')

  ctx.disposeEffects()
  assert.equal(ctx.listenerCount('session/event'), 0, '卸载后必须移除监听')
})
