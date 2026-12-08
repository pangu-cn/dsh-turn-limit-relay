# dsh-turn-limit-relay

给「有会话轮次上限」的对话场景做**自动接力**：一个会话累计到 N 个**用户对话轮次**后，
复用/生成压缩摘要，创建一个新会话并把摘要作为它的第一条消息，旧会话保留并追加可见交接说明。

- 只统计真人轮次（`source.kind === 'user'`），不统计压缩检查点、系统提醒、goal/schedule 注入等合成消息。
- 交接只发生一次；冷却期、接力链上限、排除规则、崩溃恢复都由落盘状态保证。
- 支持**模型白名单**：只有路由**完全等于**白名单里某个 `provider/model` 的会话才计数、才交接（`[]` = 不限制）。
- 复用宿主已有的 `compaction/summary`，不会重复调用模型；只有没有现成摘要时才调用宿主压缩。
- **有 GUI 配置表单**：导出了 `Config` 表单 schema，在 设置 → 插件 → `dsh-turn-limit-relay` 里直接改，保存即写回记为 profile 配置，不用手改 YAML。

```
每条 user/message
  → 排除规则（标题 / 会话ID / preset / origin）+ 模型白名单（allowedModels）
  → 命中才 +1（每个会话独立计数，落盘 counters.json）

阈值到达(turn/end)
  → state.json 标记 pending
  → agent.cancel + await agent.whenIdle()   （确保旧会话空闲）
  → 复用 compaction/summary ／ ctx.compaction.compactNow ／ 本地确定性摘要
  → summaries/<旧会话ID>.md 落盘（崩溃恢复输入）
  → ctx.agents.create({ cwd, agentPreset, provider, model })（新会话）
  → 注入 "[上一会话轮次上限交接 · 来源 <旧ID>]\n<摘要>"
  → 旧会话日志追加可见说明
  → handoff=done、写 depth / cooldown、清 pending
```

## 安装

推荐用 Plugin Manager（会写 profile 的 `cordis.patch.yml` 并安装包）：

```
plugin_manager install_bundle  target=<绝对路径>/dsh-turn-limit-relay
```

手工方式（等价）：

1. 把本目录放进 profile 的插件目录（或任意可解析路径）；
2. 在 profile 的 `cordis.patch.yml` 里加入 `cordis.patch.yml` 中的 `insert` 行；
3. 重新加载 profile（`app-boot/config-reload` 或重启）。

> 本地开发/跑测试前先 `npm install`（唯一运行时依赖是 `@deepseek-ai/schemastery`，
> 由它产出 GUI 表单 schema；`plugin_manager install_bundle` 会自动装好）。

## GUI 配置（推荐，不用手改 YAML）

DSH 的插件配置是「schema 驱动」的：**插件导出 `Config`（Schemastery schema）后，
宿主会自动为这一行渲染一个可编辑表单**，不需要写任何客户端代码。

1. 设置（Settings）→ 插件（Plugins）→ 找到 `dsh-turn-limit-relay` → 打开它的 bundle/行页面；
2. 页面会按 `Config` 渲染表单：数字输入框、开关、字符串列表，每个字段下面带中文说明；
3. 修改后保存，宿主通过 `ctx.settings.mutate(ns, ops, revision)` 把这个 profile 配置项
   （`ns` = 行 id `turn-limit-relay`）写回 `cordis.patch.yml`，并立即生效（`applies: 'live'`）。

机制依据（宿主源码）：

| 环节 | 宿主能力 |
|---|---|
| 表单从哪来 | `ctx.settings.describe()` 遍历 profile 里每个插件行的 `Config` schema，产出 `{ ns, schema, value, revision, applies: 'live' }` |
| 页面策略 | `ctx.settings.configure({ auto })`，`auto` 默认 `true` → 自动生成表单页 |
| 保存 | `settings.update/replace/mutate(ns, …, expectedRevision)` → `configEditor.edit()` → 原子写 profile patch |
| 客户端渲染 | 插件管理页的 `plugins.bundle.config` / `plugins.row.config` 槽位（自定义 UI 时才需要占用）+ 内置 `configForm` 表单渲染器 |

因此本插件不需要任何客户端（client half）代码；字段说明就是 `lib/schema.js` 里的 `.description()`。
`test/schema.test.js` 会校验「表单字段 ⊇ 运行时字段」「表单默认值 = 运行时默认值」，
避免 GUI 与真实行为漂移。

卸载/回滚见文末。

## 配置

`cordis.patch.yml` 已给出完整示例，字段含义：

| 字段 | 默认 | 说明 |
|---|---|---|
| `threshold` | `70` | 触发阈值（用户轮次数）。第 `threshold-1` 轮不触发，第 `threshold` 轮结束后触发一次 |
| `cooldownMs` | `600000` | 交接完成后的**全局**冷却期（10 分钟）。冷却内任何会话都不触发 |
| `maxChainDepth` | `3` | 接力链上限：`depth` 达到该值即停止自动接力（原会话 depth=0） |
| `reuseExistingSummary` | `true` | 优先复用旧会话日志里最新的 `compaction/summary` |
| `useHostCompaction` | `true` | 没有现成摘要时调用 `ctx.compaction.compactNow(agent, signal)` |
| `localDigestFallback` | `true` | 宿主未挂压缩服务时生成**确定性截断摘要**（不调用模型，带明确标注） |
| `excludeTitles` | `[]` | 会话标题正则（`i18n` 无关，`u` 标志）。命中则**不计数、不触发** |
| `excludeSessionIds` | `[]` | 会话 ID 正则 |
| `excludeAgentPresets` | `[]` | agent preset 精确匹配 |
| `excludeOrigins` | `['subagent']` | 按 `session.header.origin` 排除（子代理会话默认排除） |
| `allowedModels` | `[]` | **模型白名单**：只有路由**完全等于**其中某项的会话才计数、才交接。`[]` = 不限制。每项必须是完整的 `provider/model`（如 `deepseek/deepseek-chat`），精确匹配、大小写不敏感；**不支持正则或通配符**——非法项会被忽略并告警；非空白名单时未知路由 fail-closed |
| `countSources` | `['user']` | 计入轮次的 `source.kind`（Web 输入是 `user-rpc`，其 `kind` 也是 `user`） |
| `startNewSession` | `true` | `true`：`agent.followup()` 注入并立刻开跑；`false`：`agent.inject()` 等用户下一句话 |
| `cancelBeforeHandoff` | `true` | 交接前若旧 agent 仍在跑，先 `cancel({kind:'hook'})` |
| `cancelKeepInbox` | `true` | cancel 时保留旧会话排队输入（`false` 则丢弃） |
| `linkParentSession` | `false` | 是否把新会话 `header.parentSession` 指向旧会话（默认关闭，避免被当成子代理会话） |
| `stateDir` | `''` | 状态目录；空 = `$DSH_HOME/turn-limit-relay`，`$DSH_HOME` 缺省 `~/.dsh` |
| `persistDebounceMs` | `250` | `counters.json` 落盘 debounce |
| `dispatchDelayMs` | `200` | `turn/end` 之后延迟多久执行交接（等本轮彻底 settle） |
| `maxAttempts` | `3` | 单次交接最大重试次数，超过标记 `failed` 不再自动重试 |
| `recoverOnStart` | `true` | 进程启动时扫描未完成交接并恢复 |
| `sessionIdPrefix` | `'session'` | 新会话 ID 前缀（`<prefix><uuid>`，与宿主一致） |
| `noticeTemplate` | 见下 | 旧会话可见说明模板，占位符 `{threshold}` `{target}` |
| `handoffHeaderTemplate` | 见下 | 注入新会话的标题行模板，占位符 `{source}` `{target}` `{threshold}` |

默认模板：

```text
noticeTemplate: '本会话已达到 {threshold} 轮上限，工作已交接至新会话 {target}。'
handoffHeaderTemplate: '[上一会话轮次上限交接 · 来源 {source}]'
```

### 模型白名单

只有**当前路由**（`<provider>/<model>`）**完全等于** `allowedModels` 里某一项的会话才参与计数与交接：

```yaml
allowedModels:
  - deepseek/deepseek-chat
  - openai/gpt-4o
```

规则（全部为字面量比较，**不支持正则/通配符**）：

- 每项必须是完整的 `provider/model`；比较时大小写不敏感、两端空白忽略。
- 写成 `deepseek`（只有 provider）、`deepseek/*`、`*/gpt-4o`、`a/b/c` 都会被**忽略并告警**，
  不会静默匹配一大片；`''` 空项直接丢弃（不报警，方便 GUI 里删行）。
- `[]`（默认）表示不限制，行为与旧版完全一致。
- 配置了非空白名单但**所有项都非法**时 → 一个都不允许（fail-closed），而不是退化成“不限制”。
- 命中判定用的是**当前路由**：优先 `session.requestHeader().config`（最近一次真实请求），
  其次 `agent.options`（创建会话时写入），最后 `agentDefaultModel.currentSelection()`。
- 非空白名单 + 路由未知 ⇒ **fail-closed**（不计数、不交接），并在 debug 日志里给出
  `model-not-whitelisted` 原因；等下一次出现可判定路由的消息后自动恢复。
- 交接执行前会再校验一次（防御性）：期间模型被切到白名单外，交接会被标记 `skipped`
  并清掉 pending，不会在非白名单模型上开新会话；路由恰好未知时按“放行”处理，避免卡死恢复流程。

## 状态文件

```
<stateDir>/counters.json     { version, updatedAt, sessions: { <会话ID>: { count, lastSeq, updatedAt } } }
<stateDir>/state.json        { version, updatedAt, cooldowns, depths, pending, handoffs }
<stateDir>/summaries/<id>.md 每个旧会话的交接摘要（崩溃恢复用）
```

所有写操作都是 `临时文件 + rename` 原子写，并经单一写队列串行化。
`counters.json` 用于跨重启保留计数；插件首次看到某会话时会**从会话日志折叠重建**计数（`lastSeq` 去重），
因此重装插件、重启进程都不会重复计数。

`handoffs.<id>.status` 状态机：

```
prepared → summarized → created → injected → notified → done
                                         ↘ failed（重试超限）
```

`depths.<会话ID>` 记录接力代数；`cooldowns.{<会话ID>|'*'}` 记录冷却时间戳。

## 回滚

| 目标 | 操作 |
|---|---|
| 停用插件 | `plugin_manager set_plugin` 关闭该行，或从 `cordis.patch.yml` 删除 `id: turn-limit-relay` 行后重载 |
| 完全移除 | `plugin_manager remove_bundle` |
| 重置计数/状态 | 删除 `<stateDir>`（下次启动会按会话日志重建计数，但不再知道历史交接，可能对已交接会话重新计数） |
| 把会话“搬回”旧会话 | 旧会话未删除、未改 ID；直接用旧会话继续对话即可（它已被标记 `done`，不会再自动接力） |

已创建的新会话不会被插件删除；不需要时按普通会话删除即可。

## 与宿主 API 的对照（实现依据）

| 需求写法 | 宿主实际能力 | 本插件做法 |
|---|---|---|
| 监听 `user/message` | 不是 Cordis 事件，是**持久会话事件类型**；Cordis 侧通过 `session/event(session, event)` 提供提交后的追加流 | 订阅 `session/event`，按 `event.type` 过滤 |
| `turn/end` 钩子 | 同为会话事件；Cordis 的 `agent/turn-stopping` 在 turn 关闭**之前**触发，不满足“等本轮完全结束” | 用 `turn/end` 事件 + `agent.whenIdle()` 双保险 |
| 复用 `compaction/summary` | 事件存在，且 `data.summary: ContentBlock[]` 就是模型产出的摘要 | 取日志中最新一条，零额外模型调用 |
| `compactIfNeeded` / `compactNow` | ✅ `ctx.compaction.compactNow(agent, signal)`、`compactIfNeeded(agent, trigger, signal)`；入参 `{session, options, runMaintenance}`，`Agent` 直接满足 | 在 `whenIdle()` 之后调用 `compactNow` |
| `ctx.agents.create()` | ✅ `create(options)` → `Promise<AgentHandle>`；`CreateAgentOptions = { sessionId, meta{cwd,parentSession?,agentPreset?}, agentOptions{provider,model,reasoningEffort,maxTokens}, setup?, seed? }` | 直接使用；`agentOptions` 取旧会话 `requestHeader().config`（回退 `agentDefaultModel`），`meta.cwd` / `meta.agentPreset` 沿用旧 header |
| `sessionController.create` | ❌ 无公开服务；宿主内部是 `session-controller` 的私有 `ensureSession()`，其实体路径正是 `ctx.agents.create({meta:{cwd,agentPreset}, agentOptions, setup})`，`setup` 里 `agentPresets.resolve()+mount()` 挂载预设组合 | 复刻该路径：`agents.create` + `agentPresets.resolve/mount` |
| `handle.whenIdle()` | 在 **agent** 上：`AgentHandle = {agent, dispose()}`，`agent.whenIdle(): Promise<void>` | 用 `agent.whenIdle()` |
| 旧会话追加可见说明 | ✅ `session.append('user/message', message, { surfaceOp: 'append' })`；`user/message` 不受 turn 约束，且不会唤醒 agent | 用它，说明出现在聊天记录末尾 |
| `source.kind === 'user'` | ✅ `MessageSourceMap.user = {kind:'user'}`；Web 提交是 `user-rpc`（`kind` 同为 `user`） | 按 `kind` 判定，两种输入都计入 |
| 排元数据 | ✅ `session.header = {cwd, parentSession?, origin?, delegationDepth?, agentPreset?}`；标题用 `ctx.sessionTitle.get(session).title` | 标题/ID/preset/origin 四类排除 |
| 新会话首条消息 | ✅ `agent.followup(msg)`（下一轮 + 唤醒）或 `agent.inject(msg)`（不唤醒） | 默认 `followup`，可配 |

消息来源 `kind` 使用 `turn-limit-relay`（注入）与 `turn-limit-relay-notice`（旧会话说明），
因此插件自己写入的 `user/message` **不会**被再计为一次用户轮次。

## 已知限制

1. **不会加入 Workspace 侧边栏分组**：宿主把会话挂到 workspace 是 `session-controller` 的私有能力，插件只用 `agents.create`，新会话出现在会话列表但不在原分组里。
2. **预设组合依赖 `agentPresets`**：若当前组合没有挂 `agentPresets` 服务，新会话只复制 `agentPreset` 标识，不重新挂载预设组合（此时工具集来自宿主默认组合）。
3. **本地摘要不是模型摘要**：`localDigestFallback` 只截取最近 `digestMessageLimit` 条消息，并显式标注“未调用模型”。需要高质量摘要请保留 `compactNow` 路径。
4. **`compactNow` 需要压缩服务已挂载且旧会话 idle**；失败会退化为本地摘要，并在日志中告警。
5. **崩溃恢复只在源会话重新变为 live 时继续**（否则等它下一次 `turn/end` 再重试）；恢复期间目标会话 ID 与摘要都从磁盘读取，不会重复创建。
6. **`threshold` 事后调小不会回放历史**：计数器是增量 + 日志折叠，已 `done` 的会话不再触发；`failed` 的会话需手工删状态才会重试。
7. 交接只针对“用户轮次上限”这一场景；不处理 token 压力（那是宿主压缩策略的职责），也不递归处理新会话内的即时阈值（受 `maxChainDepth` + 冷却保护）。
8. `counters.json` 每会话一个小对象，没有自动清理；长期运行后可删除整个 `stateDir` 重置（计数会按会话日志重建）。
9. 白名单按**每条消息发生时的当前路由**判定：会话中途把模型切到白名单外，之后的新轮次不再计数、也不再交接（已有计数保留，不回收）；反过来切回白名单内则从当前计数继续。
10. 只有**白名单**是纯字面量匹配；`excludeTitles` / `excludeSessionIds` 仍然是正则（那是“排除”语义，不是白名单），非法正则会被告警并丢弃。
11. GUI 表单由 Schemastery 生成：数组字段是“字符串列表”编辑器，不适合放很长的正则；复杂排除规则仍建议直接写 YAML（或在表单里保存后手工微调）。

## 测试

```powershell
cd dsh-turn-limit-relay
npm install     # 首次：装 @deepseek-ai/schemastery（表单 schema 依赖）
npm test        # node --test test/*.test.js
```

开发期还可以只校验 `cordis.patch.yml`（需要能解析到 `yaml` 模块，例如把 `NODE_PATH` 指向 DSH 安装目录的 `node_modules`）：

```powershell
node scripts/validate-patch.mjs
```

14 个用例，全部通过（`node --test`，使用临时目录 + 宿主形状的替身；除表单 schema 外无外部依赖）：

| 用例 | 覆盖验收点 |
|---|---|
| `用例1：第 69 轮不触发，第 70 轮结束后触发一次且仅一次` | 1、2、3、4（幂等单次）、6（计数与状态跨重启） |
| `用例2：冷却期内不重复触发，冷却期过后才恢复接力` | 4（冷却期抑制与过期） |
| `用例3：排除正则命中的会话不计数、不触发` | 5（标题正则、`origin=subagent`、纯判定函数契约） |
| `边界：接力链超过 3 代停止自动接力` | 4（`maxChainDepth`，depth 2 可接力到 3，depth 3 停止） |
| `边界：无现成摘要时调用宿主压缩能力（compactNow）` | 交接摘要走宿主压缩体系 |
| `幂等：交接过程中崩溃后重启可恢复，且不重复创建会话` | 6（崩溃恢复、不重复建会话/注入/写说明） |
| `旧会话仍在跑 turn 时，交接前先 cancel 并等待 whenIdle` | 2（`agent.cancel()` + `whenIdle()`） |
| `index.js：apply 挂载 → 阈值触发交接 → 卸载` | 插件装载/卸载与 `session/event` 订阅 |
| `白名单契约：完整 provider/model 精确匹配，不支持正则或通配符` | 白名单字面量语义（大小写、非法项告警、全非法 fail-closed） |
| `白名单：只有 allowedModels 命中的会话才计数与交接` | 命中则正常接力；`openai/gpt-4o` 不计数、不触发 |
| `白名单：路由未知时 fail-closed` | 未配置路由时不计数；补上合法路由后恢复接力 |
| `GUI：Config 表单覆盖全部字段且有说明文本` | 26 个字段全部进表单、每个都有 description |
| `GUI：表单默认值与运行时 DEFAULTS 一致` | 表单默认值不会与运行时漂移 |
| `GUI：表单保存的值会被运行时规范化接受` | GUI 保存 → `normalizeConfig` 无告警 |

## 目录

```
dsh-turn-limit-relay/
├── index.js              # apply(ctx, config) + 导出 Config（GUI 表单 schema）
├── cordis.patch.yml      # 示例配置（全部字段）
├── lib/config.js         # 默认值、校验、状态目录解析（无外部依赖）
├── lib/schema.js         # Schemastery 表单 schema（GUI 字段与说明）
├── lib/allowlist.js      # 模型白名单（完整 provider/model 精确匹配）
├── lib/store.js           # counters.json / state.json / summaries 原子写
├── lib/session.js         # 轮次折叠、摘要复用、本地摘要、消息构造
├── lib/relay.js           # evaluateRelay 判定 + 交接状态机 + 崩溃恢复
├── scripts/validate-patch.mjs  # 开发用：只校验 patch 配置
└── test/                  # helpers + relay.test.js + apply.test.js + schema.test.js
```
