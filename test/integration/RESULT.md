# dsh-toolbox × DSH 0.3.0 真实依赖集成验证

**结论：全部通过（10/10）**，在 Node 22.23.1 与 DSH 自带 Electron Node 24.22.3 上各跑一遍，行为一致。
**未发现插件源码层面的额外不兼容**：本轮唯一必需的 0.3 适配（`tools.schemas()` → `tools.getAll()`）已被覆盖，其余设计假设全部实测成立。
另附**负向对照**：用 `git HEAD`（修复前）的源码在同一宿主上跑，确认旧代码在 0.3 下"完全不生效"——证明本套断言确实有判别力，不是空跑。

验证对象（运行时的实际工作树，非 HEAD）：

| 文件 | SHA256 前 16 位 |
| --- | --- |
| `index.js` | `94F72B346D300734` |
| `lib/tool-groups.js` | `4FF6070D42DC474C` |
| `lib/panel-service.js` | `85ED67F4EDE023DC` |
| `lib/config.js` | `02FF019E32057A4A` |
| `package.json` | `4F32251661AE98DB` |

`git rev-parse --short HEAD` = `80b4a25`；`lib/tool-groups.js`、`lib/panel-service.js`、`package.json` 为已修改状态（与上表一致）。

---

## 1. 依赖与运行环境

`test/integration` 是独立私有工程（`"private": true`、`"type": "module"`），全部依赖 pin 精确版本，
安装自官方 registry：

```
cd <repo>/test/integration
npm install --registry=https://registry.npmjs.org/ --no-audit --no-fund
```

| 包 | 安装版本 | 在 harness 中的角色 |
| --- | --- | --- |
| `@deepseek-ai/cordis` | `4.2.0` | **真实**插件/上下文/服务运行时 |
| `@deepseek-ai/dsh-tools` | `0.3.0-rc.1` | **真实** `ctx.tools`（`ToolsService`）、`NativeToolRegistry`、执行管线 |
| `@deepseek-ai/dsh-tool-registry-native` | `0.3.0-rc.1` | **真实**根注册表插件（`ctx.tools.setRoot(new NativeToolRegistry())`） |
| `@deepseek-ai/dsh-system-prompt` | `0.3.0-rc.1` | **真实** tool-schema provider（`ToolsService.inject = ['systemPrompt']` 强制需要它） |
| `@deepseek-ai/dsh-scope` | `0.3.0-rc.1` | **真实** `createScope` / `scopeTarget` |

Node：`v22.23.1`（本机默认）与 `v24.22.3`（DeepSeek Harness 自带 Electron 44.11.5，
`ELECTRON_RUN_AS_NODE=1`）——两者结果相同。

`test/integration/node_modules` 已在忽略范围内，无需改 `.gitignore`：

```
$ git check-ignore -v test/integration/node_modules
.gitignore:1:node_modules/        test/integration/node_modules
```

### 唯一的 stub

| 服务 | 处理 | 理由 |
| --- | --- | --- |
| `sessionProjections` | stub：`register()` 返回 `{ stateOf: () => undefined }` | 真实 `SystemPrompt` 的 `static inject = ['sessionProjections']`，且 `[Service.init]` 只调用 `register()`；harness 从不组装带 session 的 prompt，故该句柄的其余方法不会被执行。会话持久化与工具分组无关。 |

其余全部真实：工具注册走真实 `ctx.tools.register()`，根注册表是真实 `NativeToolRegistry`，
agent 作用域由真实 `createScope(rootCtx, agent)` 铸造，`agent/created` 用真实
`rootCtx.serial(scopeTarget(agent, agent), 'agent/created', { agent, source })` 派发。

## 2. 运行命令与退出码

```powershell
cd <repo>/test/integration

# 本机 Node
node run.mjs

# DSH 自带 Node 24（更贴近真实运行时）
$env:ELECTRON_RUN_AS_NODE=1
& '<DSH 安装目录>\DeepSeek Harness.exe' run.mjs

# 负向对照（修复前源码）
node negative-control\run.mjs
```

退出码：全通过 `0`，任一断言失败 `1`（已用一份故意改坏期望值的临时副本实测：打印 `FAIL` +
`AssertionError` diff，`EXITCODE=1`；正常跑 `EXITCODE=0`）。

## 3. 断言与实测输出

`node run.mjs`（Node 22.23.1）原样输出：

```
INFO  node v22.23.1
INFO  after boot, global view = ["browser_open","read","todo_write","web_fetch","web_search"]
INFO  plugin mounted (rootCtx.plugin returned an awaited fiber)
INFO  agent/created delivered through scopeTarget carrier; listener promise awaited by ctx.serial()
PASS  a. agent view hides request/close groups, keeps open -> ["read","todo_write","web"]
PASS  b. global view (tools.getAll() without scope) still has all 5 -> ["browser_open","read","todo_write","web_fetch","web_search"]
PASS  b2. real SystemPrompt assembly declares the same tools the agent can call -> ["read","todo_write","web"]
PASS  c. panel snapshot: no warnings, toolTotal 5, correct claims -> {"toolTotal":5,"hidden":1,"onDemand":2,"agents":1,"matched":{"web":["web_fetch","web_search"],"browser":["browser_open"],"todo":["todo_write"]},"states":{"browser_open":"hidden:browser","read":"active:null","todo_write":"active:todo","web_fetch":"ondemand:web","web_search":"ondemand:web"},"preview":{"matches":[],"shadowed":2,"error":null}}
PASS  d. calling the "web" entry tool reveals its group for this agent only -> {"value":{"group":"web","tools":["web_fetch","web_search"]},"content":[{"type":"text","text":"Group \"web\" is now available (2 tools): web_fetch, web_search."}]}
PASS  d2. the reveal belongs to one agent only -> {"secondAgent":["read","todo_write","web"]}
PASS  d2b. agent/disposed drops the controller bookkeeping -> {"agents":1}
PASS  d3. a session log with a "web" tool/call mounts already revealed -> {"resumed":["read","todo_write","web","web_fetch","web_search"]}
PASS  e. a tool registered after mount joins the group on the tools/change resync -> {"changes":1,"agentView":["read","todo_write","web","web_extra","web_fetch","web_search"],"webMatched":["web_extra","web_fetch","web_search"],"secondCall":{"group":"web","tools":["web_extra","web_fetch","web_search"]}}
PASS  f. disposing the agent scope and the plugin leaves the global registry intact -> {"afterScope":["browser_open","read","todo_write","web_extra","web_fetch","web_search"],"afterPlugin":["browser_open","read","todo_write","web_extra","web_fetch","web_search"]}

SUMMARY 10/10 checks passed
```

配置与任务要求一致：

```js
[{ id:'web', tools_regex:'^web_', description:'Web tools', status:'request' },
 { id:'browser', tools_regex:'^browser_', description:'Browser tools', status:'close' },
 { id:'todo', tools_regex:'^todo_', description:'Todo', status:'open' }]
```

全局工具 5 个：`web_search`、`web_fetch`、`browser_open`、`todo_write`、`read`；动态新增 `web_extra`。

| 断言 | 要求 | 实测 | 说明 |
| --- | --- | --- | --- |
| a | agent 视图 == `{todo_write, read, web}` | ✅ `["read","todo_write","web"]` | 另证隐藏发生在**注册表层**：`tools.get('web_fetch', agent)`/`get('browser_open', agent)` 均为 `undefined`，而 `tools.get('web_fetch')` 有值 |
| b | 全局视角仍有全部 5 个 | ✅ 5 个 | 核心修复点：`getAll()` 不带 scope |
| b2（附加） | 真实 `SystemPrompt.assemble({scope})` 声明的工具与 a 一致 | ✅ `["read","todo_write","web"]` | 直接验证"模型上下文"，不是只看注册表 |
| c | 无 warnings、`toolTotal===5`、命中正确 | ✅ `warnings=[]`、`toolTotal=5`、`web.matched=["web_fetch","web_search"]`、`browser.matched=["browser_open"]`、`todo.matched=["todo_write"]` | 另核 `hidden=1`、`onDemand=2`，每工具状态 `active/hidden/ondemand` 全对；`preview('^web_')` 返回 `matches=[] shadowed=2`（末尾追加的候选被更靠前的 `web` 组抢走 2 个） |
| d | 调入口工具后本 agent 出现 `web_*`、仍无 `browser_*` | ✅ `value={"group":"web","tools":["web_fetch","web_search"]}`，content 渲染文本正确；视图变 `["read","todo_write","web","web_fetch","web_search"]` | 走真实 `tools.execute({calls,signal,agent})` 执行管线 |
| d2（附加） | 展开只属于一个 agent | ✅ 第二个 agent 仍是 `["read","todo_write","web"]` | 验证 `restrict` 的 per-scope 语义 |
| d2b（附加） | `agent/disposed` 清账 | ✅ `agents=1` | 控制器 `release()` 生效 |
| d3（附加） | resume/fork 从 session 日志重放 | ✅ 带 `{type:'tool/call', data:{name:'web'}}` 日志的 agent 挂载后即 `["read","todo_write","web","web_fetch","web_search"]` | 事件形状与真实 0.3 写入一致（见 §5.8） |
| e | 动态注册 `web_extra` 后进入 web 组认领 | ✅ `tools/change` 触发 1 次；视图 `["read","todo_write","web","web_extra","web_fetch","web_search"]`；`web.matched` 含 `web_extra`；再调入口工具返回含 `web_extra`；`browser_*` 仍隐藏 | `register()` 自身 emit + 插件 `syncAll()` 补一轮 |
| f | `scope.dispose()` 后全局仍是 5+1、插件 `dispose()` 不抛错 | ✅ 两次快照均为 6 个全局工具；作用域内注册的 `web` 入口工具随之消失（`tools.get('web')===undefined`）；`rootCtx.get('toolbox')` 在插件卸载后为 `undefined` | 覆盖"agent 作用域先消失、插件后卸载"的路径 |

## 4. 负向对照：旧代码在 0.3 下确实失效

`node negative-control/run.mjs` 会从 `git HEAD` 抽出修复前的 `index.js` + `lib/*`（写入被 git 忽略的
`negative-control/snapshot/`），用**同一套宿主**跑：

```
pre-fix agent view       : ["browser_open","read","todo_write","web","web_fetch","web_search"]
pre-fix panel toolTotal  : 0
pre-fix panel warnings   : ["[toolbox] 读取工具列表失败：c.tools.schemas is not a function"]
pre-fix web_fetch scoped : visible

CONFIRMED: on DSH 0.3 the pre-fix source hides nothing (agent sees every global tool),
the panel reports toolTotal 0 and records "读取工具列表失败". These are exactly the
conditions run.mjs assertions (a)/(b)/(c) reject, so the positive run is discriminating.
```

即：旧代码读到的是 `TypeError: c.tools.schemas is not a function`，被 `try/catch` 吞成一条 warning，
认领表为空 ⇒ 不隐藏任何工具、面板 `toolTotal=0`。与主 agent 的判断完全一致。

## 5. 真实 DSH 0.3 行为与源码位置（本次确认）

以下路径均在 `test/integration/node_modules/@deepseek-ai/` 内（`0.3.0-rc.1` 带 `src/*.ts`）。

1. **`tools.schemas()` 已不存在**。`dsh-tools/src/index.ts` 的 `ToolsService` 只有
   `register/include/restrict/get/getAll/setRoot/setHosts/execute/guard/checkGuards`。
2. **`getAll(scope)` 的两种语义**（`dsh-tools/src/index.ts:387-389` → `visible()` `305-321`）：
   传 scope 走 `chainLayers(scope)` 并 `layers.every(layer => layer.admits(name))`（限制后视图）；
   不传 scope 只取 `layers.global.candidates(undefined)`（全局视图）。**必须用无参写法**读全量工具名。
3. **`restrict({deny})` 只能在 scoped ctx 调用**（`index.ts:273-296`）：全局 ctx 直接抛
   "would mask every agent"；`allow` 里的名字必须是已存在的 inherited 工具，而 `deny` 接受尚未出现的名字。
4. **`register()` 的硬契约**（`src/entries.ts:40-58`）：`output.schema` + `output.render` 必填，且
   `output.schema` 要过 `assertSupportedJsonSchema`；`parameters` 里 `type:'object'` 必须显式
   `additionalProperties`。插件入口工具的 definition 完全符合。
5. **`ToolsService.inject = ['systemPrompt']`**（`index.ts:114`），`SystemPrompt.inject = ['sessionProjections']`
   （`dsh-system-prompt/src/index.ts:493`）。所以最小宿主至少要提供 `sessionProjections`；
   这也是本 harness 唯一的 stub。
6. **agent 既是作用域 key 又是事件载体**：`dsh-agent/src/dispatch.ts:95` 与 `src/index.ts:547` 都是
   `scopeTarget(agent, agent)`，即 `ScopeKey === agent`，所以 `ctx.tools.getAll(agent)` / `execute({agent})`
   传的是 agent 对象本身，不是 `agent.ctx`。
7. **`agent/created` 用 serial 派发并 await 监听器**（`dsh-agent/src/index.ts:632`：
   `await this.ctx.serial(entry.carrier, 'agent/created', { agent, source })`）。这正好支撑
   `lib/tool-groups.js` 里"监听器必须 return 挂载 promise"的设计——0.3 下该保证真实有效。
   `agent/disposed` 的 payload 是 `{ agent }`（`src/index.ts:596`）。
8. **`tool/call` 持久化字段**：`dsh-tools/src/batch.ts:243-250` 写入
   `{ turn, step, callId, name, arguments }`，与插件 `readRevealed()` 读的 `event.data.name` 完全对应
   （断言 d3 实证）。
9. **`execute()` 的输入/输出**（`dsh-tools/src/registry.ts:52-95`）：`calls` 里的 `arguments` 是
   **JSON 字符串**（不是对象）；返回 `{ results: [{callId, result}], additionalContexts, concluded }`，
   `result.value` 是 `output.schema` 校验后的规范值，`result.content` 是 `render()` 的投影。

## 6. 插件源码层面的额外不兼容

- **没有发现新的不兼容**。已修复的两处（`lib/tool-groups.js:143` 与 `lib/panel-service.js:107` 的
  `schemas()` → `getAll()`）是 0.3 唯一必需的适配，且分别被断言 (a)/(b)/(e) 与 (c)/(b2) 覆盖。
- 三条经实测**成立**、但值得写进注释的设计假设（不算缺陷）：
  1. `controller.applyTo()` 返回的挂载 promise 只有在宿主用 **serial** 派发 `agent/created` 时才被 await；
     0.3 确实如此（§5.7）。若未来宿主改为 `emit`，插件的"第一次请求前必须已生效"保证会静默失效，
     插件侧无法自保——建议保持现状即可。
  2. 读全局工具名只能 `tools.getAll()` 无参；任何"传 agent 再读"都会在 deny 施加后自我缩水。
     当前实现正确，且 d3 的重放路径也不会误用（`readRevealed` 只读 session，不读 tools）。
  3. `Controller.dispose()` 对"作用域已先销毁"的 agent fiber 再 `dispose()` 是幂等的（断言 f 覆盖），
     不会抛错。
- 未覆盖、建议仍由插件单测负责的部分：面板写路径 `saveGroup/deleteGroup/moveGroup`
  需要真实的 `configEditor` 服务（本 harness 没有 compose，`snapshot.editable === false`），
  以及 `client.js` 浏览器半边。

## 7. 产物清单

| 路径 | 作用 |
| --- | --- |
| `test/integration/package.json` | 私有 ESM 工程，pin 精确版本，`npm test` → `node run.mjs` |
| `test/integration/package-lock.json` | 锁定实际安装树（`node_modules` 已被 `.gitignore` 覆盖） |
| `test/integration/run.mjs` | 主验证脚本：a/b/b2/c/d/d2/d2b/d3/e/f 共 10 项断言 + 失败诊断 + 退出码 |
| `test/integration/harness/host.mjs` | 真实宿主搭建（真实 tools/native/systemPrompt/scope，唯一 stub `sessionProjections`） |
| `test/integration/harness/tool-defs.mjs` | 5 个全局工具 + `web_extra` 的 `ToolDefinition`，以及测试用分组配置 |
| `test/integration/negative-control/run.mjs` | 负向对照：修复前源码在 0.3 下失效的实证 |
| `test/integration/negative-control/extract.mjs` | 从任意 git revision 抽取宿主半边源码到 `snapshot/` |
| `test/integration/negative-control/snapshot/` | 运行时生成的对照副本（自带 `.gitignore`，不入库） |
| `test/integration/RESULT.md` | 本文件 |

## 8. 复现限制

- 断言只依赖公开 API（`ctx.tools.*`、`ctx.serial` + `scopeTarget`、`createScope`、`systemPrompt.assemble`、
  `ctx.get('toolbox').state()/preview()`），不触碰插件私有状态。
- 宿主侧唯一非真实件是 `sessionProjections`；它不参与工具注册、限制、分组或执行。
- 真实 DSH 应用内的 profile 配置、UI 面板渲染、以及 `configEditor` 写回均不在本 harness 范围。
