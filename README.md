# dsh-toolbox（工具箱）

按正则把**全局注册的工具**分组，并用三种状态控制它们在模型上下文里的存在方式。左侧栏提供一个面板，可以直接增删改分组——写的是 profile 的 `cordis.patch.yml`。

## 新对话开关（0.2.2）

新建对话时可单独或同时打开「禁用 OpenViking」和「禁用 Web Tools」两个滑块开关（滑块移到右侧表示已启用禁用）。等待保存成功再发送。首次发送后锁定，恢复会话和子智能体沿用。全新的空白会话默认都关闭；如果 DSH 复用同一个还未发送的空白会话，保留该会话已确认的选择，避免清掉用户打开的禁用项。开关不会放宽已有的分组限制。

「禁用 Web Tools」只限制 `mcp__web_tools__*`，不禁用浏览器、命令行或其他联网工具。

首次发送以 Host 已确认的选项为准。桌面输入框会在读取或保存期间暂停发送；若从另一个客户端或直接调用会话接口，在本次保存完成前发出首条消息，Host 无法知道尚未收到的选择。请在看到保存成功后再从其他入口发送。

### 可选：接管 OpenViking

仅隐藏 MCP 工具不能阻止官方插件自动上传。默认不接管，未接管时不能打开「禁用 OpenViking」。如需启用，请先结束活跃会话、备份配置，再进行以下操作：

1. 在同一 profile 保留 `@openviking/dsh-memory-plugin@1.0.6` 包，但停用它的独立入口 `openviking-memory-runtime`。不要让两个入口同时运行。
2. 给 DSH 启动进程设置 `OPENVIKING_PENDING_DIR`，指向当前 profile 专用的、新建或空的绝对路径。不要指向 `~/.openviking/pending`，也不要把旧队列复制进去；官方插件会跨会话重放同一目录中的条目。未设置专用目录时，工具箱拒绝接管。
3. 把工具箱原配置数组移至 `groups` 下，保留原有分组和顺序。把官方入口的原配置（`endpoint`、`apiKey`、`recallMaxTokens` 等）**完整移到 `openViking.options` 下**，不要只写 `enabled: true`，也不要继续把连接信息留在已停用的官方条目里。工具箱只读取自己配置中的 `openViking.options`；省略时会回退到官方默认的本机 `127.0.0.1:1933` 且没有 API Key，表现为记忆请求失败并进入待上传队列、OpenViking MCP 工具无法加载。以下片段仅示意层级：

```yaml
- id: openviking-memory-runtime
  disabled: true
- id: toolbox
  config:
    groups: [] # 用原有分组数组替换
    openViking:
      enabled: true
      options:
        endpoint: https://openviking.example.com
        apiKey: <原有密钥>
        recallMaxTokens: 2000
        scoreThreshold: 0.35
        skipSubagentSessions: true
```

4. 重启后新建对话，检查开关可用。先用非敏感测试消息验证四种组合：普通会话首轮有记忆；仅禁用 Web Tools 时记忆照常；禁用 OpenViking 时服务端没有该会话的召回、写入或提交，且看不到对应 MCP 工具；两个都禁用时两组工具都不可用。恢复会话、启动子智能体和新建另一会话分别检查继承和重置。

接管后，普通新会话的画像加载推迟到首次发送。开关不清除历史记录，不阻止其他会话同步，也不是系统级网络隔离。不要删除会话策略或在禁用会话仍可能恢复时切回官方独立入口：独立入口不认识这些设置。回滚前结束这些会话并备份策略，再恢复原配置。

开发验证：`npm test` 不要求安装 OpenViking。若要用官方 1.0.6 实现对接模拟服务，使用 Node.js 22.15 或更新版本，将 `DSH_TOOLBOX_OPENVIKING_PLUGIN` 指向官方包目录，再执行 `npm run test:memory`。此测试不连接实际服务。

## 安装

```bash
dsh plugin --profile desktop add @littleplus/dsh-toolbox
```

安装后 profile 的 `dsh.profile.bundles` 会自动追加本包，`dsh.bundle.patch` 指向的 `cordis.patch.yml` 随之生效（往插件树里插入一行 `id: toolbox`）。左侧栏出现「工具箱」即装好；面板读写的是 profile 自己的 patch 层。

## 版本要求

0.2.1–0.2.2 要求 DSH `^0.3.0-rc.1`；0.2.3 起支持 DSH `^0.3.0-rc.1 || ^0.4.0-rc.1`（`package.json` 的 `engines.dsh`）。原因：DSH 0.2.3-alpha.2 把工具执行器改成了"根工具注册表"（`@deepseek-ai/dsh-tool-registry-native`），`ctx.tools.schemas()` 被移除，全局工具名改由 `ctx.tools.getAll()`（不带 scope）读取。0.2.0 只在 DSH ≤ 0.2.2 上可用；0.3.x、0.4.x 请装 0.2.1 及以上，其中 0.4.x 需要 0.2.3 及以上。0.2.3 的客户端优先读取 DSH 0.4 的 `remote:<namespace>`，并保留 0.3 的点号键回退。

## 已知限制：只管「全局注册」的工具

本插件按**全局注册表**（`ctx.tools.getAll()`，不带 scope）认领工具名。Web/Desktop profile 里 `read`、`glob`、`grep`、`bash`/`pwsh`、`web_*` 等内置工具是**按 agent preset 作用域注册**的，不在全局层，所以本插件看不到、也管不到它们（0.2.x 时代同样如此，不是 0.3 的回归）。MCP 工具、第三方插件注册的全局工具不受影响——本文档里的 OpenViking / dsh_im / browser 例子都属这一类。因此面板上的"工具数"可能少于某个会话里实际可调用的工具数。

## 三种状态

| status | 行为 |
| --- | --- |
| `open`（开启） | 完全不处理（默认）。 |
| `close`（关闭） | 匹配到的工具**从该会话的工具 schema 里消失**，不注入任何上下文。 |
| `request`（按需） | 匹配到的工具先隐藏，同时注册**一个与分组同名的入口工具**（描述 = 分组 `description`）。模型调用这个入口工具后，该组工具才出现在下一次请求的工具列表里。 |

`request` 就是渐进式披露：模型默认只看到一条"这组有什么"的说明，需要时才展开整组工具。

## 优先级：从上到下，先匹配先得

分组是**有序**的，一个工具只归属**第一个**匹配它的分组，后面的分组只看剩下的名字。这不是按状态比强弱，而是按顺序裁决。

```yaml
- { id: vk_read,  tools_regex: '^mcp__openviking__read$', status: open  }   # 先认领 read
- { id: vk_rest,  tools_regex: '^mcp__openviking__',      status: close }   # 只剩 write/…，吃不掉 read
```

上面这样写，`open` 先把 `mcp__openviking__read` 拿走了，后面那个 `close` 通配就**碰不到它**——这正是 `open` 组"保护"工具的办法。把两行对调，`close` 先吃光，`open` 一个也拿不到，于是整组 `mcp__openviking__*` 都被隐藏（包括 read）。

几个推论：

- `open` 组也会认领工具名，所以它既可能是"什么都不做"，也可能是"占位保护"，取决于放在哪。
- 正则完全相同的两组：上面那组全拿，下面那组 0 个。
- 面板上每张卡片左上角有序号，卡片上的 ↑ / ↓ 直接改优先级（就是改 YAML 里的顺序）。
- 如果某组的正则明明能匹配到工具、却一个都没拿到，卡片会写"*N* 个匹配已被上面更靠前的分组认领"，这类沉默的失效一眼能看见。

## 面板（推荐用法）

左侧栏「工具箱」里：

- **工具状态表**（默认展示）：面板顶部按名字密排**全部全局注册的工具**（见上一节的限制），颜色就是它们经过本插件处理后的实际状态——正常色=会进模型上下文，灰色删除线=被 `close` 禁用，灰色虚线=被 `request` 收在按需入口后面（新会话默认隐藏）。鼠标悬停显示它归哪个分组管。
- **列表**：每个分组一节，带序号、状态、正则、当前实时命中的工具名（调正则时一眼能看到效果）。
- **新增**：右上「新增分组」→ 填 id、正则、描述、选状态。正则边输边预览命中结果，预览按"这一行会落在哪个位置"模拟，所以加在末尾的新组会如实显示"被上面的组挡掉了几个"。
- **修改**：卡片上的「编辑」就地展开表单，四个字段都能改；改 id 会按旧 id 定位那一行并替换。
- **删除**：卡片上的「删除」（再点一次「确认删除」，防误触）。
- **调顺序**：卡片上的 ↑ / ↓ 上移下移，顺序即优先级（见上一节）。
- **状态**：卡片上直接有下拉框（开启 / 关闭 / 按需），改完立刻生效。

所有写入都经过宿主的 `configEditor`：它加锁、保留 YAML 注释、原子替换文件，然后让 Loader 热协调——本插件随之重启，配置立即生效，**不需要重启 DSH**。

第一次写入时如果 profile 里还没有本插件的配置行，`configEditor` 会自动追加一行：

```yaml
- id: toolbox
  name: '@littleplus/dsh-toolbox'
  config:
    - { id: web, tools_regex: '^web_', description: '...', status: request }
```

## 手写配置

配置也可以直接写在 profile 的 `cordis.patch.yml`（`%USERPROFILE%\.dsh\profiles\<profile>\`），用与本插件行相同的 id 覆盖 `config`。`config` 本身是分组数组（也接受 `{ groups: [...] }`）：

```yaml
- id: toolbox
  config:
    - id: web                       # 同时是 request 模式下的工具名
      tools_regex: '^web_'          # JS 正则，按 search 语义匹配工具名
      description: Web search and page fetch tools. Call this to load them.
      status: request
    - id: browser
      tools_regex: '^(browser|computer)_'
      description: Browser control tools.
      status: close
    - id: todo
      tools_regex: '^todo_'
      description: Task list tools.
      status: open
```

字段约束：

- `id`：必填，工具名字符集 `^[A-Za-z][A-Za-z0-9_-]*$`，不能是宿主保留名 `run_code`，不能重复。
- `tools_regex`：必填，字符串正则。**不做整串锚定**，`^`/`$` 自己写。
- `description`：`request` 组必填（它就是入口工具给模型看的唯一说明），其它组可空。
- `status`：`open` / `close` / `request`，缺省按 `open`。

写错的行不会让插件加载失败：它出现在面板的「配置问题」里，其余分组照常工作。手写的东西面板也认——面板改一组时只覆盖这四个字段，其它字段原样保留。

## 实际配置示例

下面这份配置直接在跑：OpenViking 的 MCP 工具集挂了一大堆名字，日常只会用到检索和读写的那几个，其余（`health`、ACL、watch、用户/组管理之类）从来不会主动调用，留着只是白占工具列表。

```yaml
- id: toolbox
  name: '@littleplus/dsh-toolbox'
  config:
    - id: openviking_default_enable
      tools_regex: ^mcp__openviking__(read|list|forget|remember|write|find|search|edit|grep)$
      description: ""
      status: open
    - id: openviking_default_disable
      tools_regex: ^mcp__openviking__.*$
      description: ""
      status: close
```

读法：

- 第一组 `open` 先把这 9 个日常工具**认领**走。它的状态是 `open`，所以对它们不做任何处理——但认领本身就是保护，名字已经归它了。
- 第二组 `close` 的 `^mcp__openviking__.*$` 看着能匹配全部，实际上只能拿到**第一组剩下的**名字（`health`、ACL、watch、用户/组等），于是只有这些从会话工具列表里消失。
- 两条正则都带 `$`，`read` 不会吃掉 `read_*` 之类的同前缀名字；`list_users`、`list_watches` 也不会被第一组的 `list` 误抓。
- `description` 留空是对的：`open` / `close` 不需要它，只有 `request` 组必填（那是入口工具唯一的说明）。

**把两行对调就全没了**：`close` 先执行会吃光整组 `mcp__openviking__*`，后面那个 `open` 一个也拿不到。面板上第二张卡片会直接写"*N* 个匹配已被上面更靠前的分组认领"，所以这种沉默的失效一眼能看见。

## 设计取舍（为什么这么实现）

- **隐藏必须走 `ctx.tools.restrict()`**，且只能从 scoped ctx 施加，所以每个 agent 挂一个声明了 `inject: ['tools']` 的微型插件，由它在 agent 作用域里注册限制和入口工具；agent 销毁时 effect 自动解绑。`tools.guard()` 做不到这件事——它只拒绝调用，省不下上下文。
- **全局工具名用 `ctx.tools.getAll()`（不带 scope）读**：带 scope 的 `getAll(scope)` 返回的是该会话"限制之后"的视图，用它算认领会在施加 deny 之后自己缩水、来回震荡；不带 scope 才是全局注册项，等价于已移除的 `schemas()`。0.3 的 `restrict({ deny })` 允许 deny 尚未出现的名字，所以这个视角可以放心使用。
- **挂载必须等完成**：`ctx.plugin()` 的 apply 是异步排队的，`agent/created` 监听器要 `await` 它，否则新会话的**第一次**请求会抢在限制生效前装配出完整工具列表（等于没隐藏）。这条是踩出来的。
- **`open` 组也要参与认领**：如果只在"需要隐藏的组"里算，`open` 就无法保护工具；所以控制器同时存"全部分组（按序，含 open）"和"需要动作的分组（不含 open）"两份视图。
- **展开 = 撤回本组那条 deny**。没有"注入 schema 文本"这种旁路：工具列表本身变了，模型下一 step 就能直接调用。
- **限制按名字集合整体重算**（先按顺序认领，再由各组状态推出 deny），`tools/change` 时对每个 agent 补一轮（MCP 之类后连上来的工具也能被管住）。重入守卫 + 签名去重是必须的：`restrict()`/`undo()`/`register()` 都会**同步** emit `tools/change`，不挡就是无限递归。
- **认领表是唯一真源**：隐藏集合、入口工具返回的名单、面板显示的命中，全部来自同一份 `claimNames()` 结果，所以面板上看到的和模型实际拿到的永远一致（包括"被上面的组抢先"的情况）。
- **展开状态按会话记**，并在 agent 重建（resume / fork）时从 session 日志里的 `tool/call` 事件重放——模型看到过的东西必须能从日志重建。新会话从"未展开"开始，这正是渐进式披露的语义。
- **入口工具名 = 分组 id**；若该名字已被现有工具占用，则不注册（宁可报错也不静默遮蔽真工具），面板会提示。
- **不自己写 YAML**：CRUD 全部交给 `configEditor.edit()`，注释、`!!js` 表达式、文件锁、失败回滚都由宿主负责。
- **不引 zod**：Remote 的 wire 描述符手写，入参用 `lib/codec.js` 里的最小 strict codec（宿主与客户端都只要求 `create().parse(value)`），所以这个包没有 `dependencies`。

## 发布（GitHub Actions）

仓库带两份工作流：

- `.github/workflows/ci.yml`：push 到默认分支或 PR 时跑语法检查、`npm test`、`npm pack --dry-run`。
- `.github/workflows/release.yml`：push `v*` tag（或手动触发）后跑测试、打包 tgz + sha256，创建 GitHub Release、发布到 npm（`--provenance --access public`）。

发版前需要在 npmjs.com 配置 **Trusted Publisher（OIDC）**，不再使用 `NPM_TOKEN`：

- 打开包 `@littleplus/dsh-toolbox` 的 **Settings → Trusted Publisher → GitHub Actions**，填写：
  - **Organization or user**：`littleplus`
  - **Repository**：`dsh-toolbox`
  - **Workflow filename**：`release.yml`
  - **Allowed actions**：勾选 `npm publish`
- 工作流使用 Node 24 + 固定 npm `11.21.3`（可信发布要求 npm ≥ 11.5.1、Node ≥ 22.14），发布时由 GitHub Actions 的 OIDC 换取短期 npm 凭证，无需长期 token。
- 仓库需要是 **public**，且 `package.json` 的 `repository` 与 GitHub 仓库一致，否则 npm provenance 会失败。
- 本仓库主仓在自建 Gitea，GitHub 是公开镜像：tag 需要同步到 GitHub 后才会触发工作流。
- 先把 `package.json` 的 `version` 改成新版本并提交，再打 tag：

```bash
git tag v0.2.1
git push origin v0.2.1
```

workflow 会拒绝 tag 与 `package.json` 版本不一致、以及 npm 上已存在的版本；只想补建/更新 GitHub Release 时，可手动触发 Release 并勾选 `skip_published`。

如果 tag 已经推上去、之后才补 npm 认证配置，不必移动 tag：在 GitHub Actions 里手动触发 **Release**，`tag` 填已有的 `vX.Y.Z` 即可；workflow 会读取默认分支上的最新 workflow 文件，再检出该 tag 的代码。

## 开发

```bash
cd dsh-toolbox
npm test                    # 等价于依次跑下面四个文件
node test/core.test.mjs     # 归一化 / 匹配 / 按序认领 / 隐藏集合判定
node test/host-integration.test.mjs  # 宿主接线：fake tools 服务（0.3 契约）→ 隐藏/入口工具/展开/工具变化
node test/panel.test.mjs    # 面板服务的增删改移：落盘形状、校验、改 id、顺序、预览、形态保留
node test/client.test.mjs   # 浏览器半区冒烟：bundle 求值、槽位注册、Remote 描述符校验、主题令牌
```

`client.test.mjs` 用假的 `window`/`react` 在 Node 里跑一遍 `client.js`，专治两类难查的问题：客户端多要求一个外部模块（宿主会静默不加载）、以及 Remote 描述符的入参 codec 不合格（点开面板才报 `has no strict codec`）。

`test/integration/` 是可选的真实依赖验证（需要联网安装 `@deepseek-ai/cordis`、`dsh-tools`、`dsh-tool-registry-native` 等 DSH 0.3 包），用来确认插件在真实工具注册表上的行为；它不在 `npm test` 与 CI 里跑，用法见该目录 `RESULT.md`。

宿主半区依赖：`ctx.tools`。面板通道需要 `typert` 与 `configEditor`（Web/Desktop profile 默认都有）：缺 `configEditor` 时面板退化为只读。
