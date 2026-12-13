// 宿主接线测试：用最小 fake 的 tools 服务模拟 **DSH 0.3 的契约**（只有 getAll/register/restrict，
// 没有已移除的 schemas()），验证 ToolGroupController 确实能算出隐藏集合、注册入口工具，
// 并在入口工具被调用后撤销对应 deny。
//
// 为什么要有这条用例：插件 0.2.0 在 0.3.0-rc.1 上崩掉，就是因为宿主侧调用了已移除的
// `ctx.tools.schemas()`——它被 try/catch 吞掉后表现为"读不到工具名 → 什么都不隐藏"。
// 这里的 fake 刻意不提供 schemas()，一旦有代码退回旧 API，用例立即失败。
import assert from 'node:assert/strict'
import { normalizeGroups } from '../lib/config.js'
import { ToolGroupController } from '../lib/tool-groups.js'

const NAMES = ['web_search', 'web_fetch', 'browser_open', 'todo_write', 'read']

/**
 * 造一个最小宿主：fake tools 服务 + 一个 agent 作用域上下文。
 * fake getAll 按真实语义区分视角：不传 scope = 全局视角；传 scope = 限制后的视图。
 * @param {unknown} config 插件 config（分组数组）。
 */
function makeHarness(config) {
  const global = [...NAMES]
  const state = { deny: [], registered: new Map(), warnings: [], restricts: 0, disposed: 0 }
  /** 真实宿主里 restrict() 返回的 disposer 由 agent 作用域持有，作用域析构时自动解除；这里照做。 */
  const scopeDisposers = []

  const tools = {
    getAll(scope) {
      if (scope === undefined) return global.map((name) => ({ name }))
      // 真实宿主里 deny 会让名字从该作用域的 getAll(scope) 中消失；这里照做。
      return global.filter((name) => !state.deny.includes(name)).map((name) => ({ name }))
    },
    register(definition) {
      state.registered.set(definition.name, definition)
      return () => state.registered.delete(definition.name)
    },
    restrict(filter) {
      state.restricts += 1
      if (!Array.isArray(filter?.deny)) throw new Error('restrict() 必须收到 deny 数组')
      state.deny = [...filter.deny]
      const dispose = () => {
        state.deny = []
      }
      scopeDisposers.push(dispose)
      return dispose
    },
  }

  const hostCtx = {
    get(key) {
      if (key === 'tools') return tools
      if (key === 'logger') return { warn: (line) => state.warnings.push(line) }
      if (key === 'agents') return { list: () => [] }
      return undefined
    },
  }

  const effects = []
  const scopeCtx = {
    tools,
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') effects.push(dispose)
      return () => {}
    },
    plugin(candidate) {
      candidate.apply(scopeCtx)
      return Promise.resolve()
    },
  }

  const agent = { id: 'agent-1', ctx: scopeCtx, session: { snapshotEvents: () => [] } }
  const { groups, errors } = normalizeGroups(config)
  assert.deepEqual(errors, [])
  return {
    controller: new ToolGroupController(hostCtx, groups),
    agent,
    state,
    global,
    effects,
    /** 模拟 agent 作用域析构：解除该作用域施加的限制。 */
    disposeScope() {
      for (const dispose of scopeDisposers.splice(0)) dispose()
    },
  }
}

// ── 1. 挂载：close 全隐藏，request 隐藏且注册入口工具，open 不动 ────────────────
{
  const harness = makeHarness([
    { id: 'web', tools_regex: '^web_', description: 'Web tools', status: 'request' },
    { id: 'browser', tools_regex: '^browser_', description: 'Browser tools', status: 'close' },
    { id: 'todo', tools_regex: '^todo_', description: 'Todo', status: 'open' },
  ])
  await harness.controller.applyTo(harness.agent)

  // 关键：没有任何 warning。旧代码在这里会记 "读取工具列表失败：c.tools.schemas is not a function"。
  assert.deepEqual(harness.state.warnings, [])
  assert.deepEqual(harness.state.deny, ['browser_open', 'web_fetch', 'web_search'])
  assert.deepEqual([...harness.state.registered.keys()], ['web'])
  // open 组不产生入口工具。
  assert.equal(harness.state.registered.has('todo'), false)
}

// ── 2. 调用入口工具：本组放出来，其余组不受影响 ────────────────────────────────
{
  const harness = makeHarness([
    { id: 'web', tools_regex: '^web_', description: 'Web tools', status: 'request' },
    { id: 'browser', tools_regex: '^browser_', description: 'Browser tools', status: 'close' },
    { id: 'todo', tools_regex: '^todo_', description: 'Todo', status: 'open' },
  ])
  await harness.controller.applyTo(harness.agent)
  const gateway = harness.state.registered.get('web')
  const result = await gateway.execute({}, {})
  assert.deepEqual(result, { group: 'web', tools: ['web_fetch', 'web_search'] })
  assert.deepEqual(harness.state.deny, ['browser_open'])
  // 入口工具的 output 契约（0.3 的 ToolOutputDefinition）：schema + render 都在，且 render 出文本块。
  assert.equal(gateway.output.schema.type, 'object')
  assert.deepEqual(gateway.output.render({}, result), [
    { type: 'text', text: 'Group "web" is now available (2 tools): web_fetch, web_search.' },
  ])
}

// ── 3. 工具集合变化（MCP 后连上来）：新工具被重新认领，入口工具报出新名单 ────────
{
  const harness = makeHarness([
    { id: 'web', tools_regex: '^web_', description: 'Web tools', status: 'request' },
    { id: 'browser', tools_regex: '^browser_', description: 'Browser tools', status: 'close' },
    { id: 'todo', tools_regex: '^todo_', description: 'Todo', status: 'open' },
  ])
  await harness.controller.applyTo(harness.agent)
  const gateway = harness.state.registered.get('web')
  // 先让 request 组展开，再验证"工具集合变化只补认领、不重复施加限制"。
  await gateway.execute({}, {})
  const before = harness.state.restricts
  harness.global.push('web_extra')
  harness.controller.syncAll()
  // 已展开的 request 组不重复施加限制（签名不变就跳过）。
  assert.equal(harness.state.restricts, before)
  assert.deepEqual(harness.state.deny, ['browser_open'])
  assert.deepEqual((await gateway.execute({}, {})).tools, ['web_extra', 'web_fetch', 'web_search'])
}

// ── 4. open 组按顺序保护：后面 close 的通配吃不到已被认领的名字 ──────────────────
{
  // 用户的真实用法：先 open 保住 read，后面的 close 通配只吃掉剩下的。
  const harness = makeHarness([
    { id: 'read', tools_regex: '^read$', description: '', status: 'open' },
    { id: 'rest', tools_regex: '^web_', description: '', status: 'close' },
  ])
  await harness.controller.applyTo(harness.agent)
  assert.deepEqual(harness.state.warnings, [])
  assert.deepEqual(harness.state.deny, ['web_fetch', 'web_search'])
}

// ── 5. 卸载：作用域 effect 被回收，残留限制解除，不抛错 ─────────────────────────
{
  const harness = makeHarness([
    { id: 'browser', tools_regex: '^browser_', description: '', status: 'close' },
  ])
  await harness.controller.applyTo(harness.agent)
  assert.deepEqual(harness.state.deny, ['browser_open'])
  harness.controller.dispose()
  for (const dispose of harness.effects) dispose()
  harness.disposeScope()
  assert.deepEqual(harness.state.deny, [])
}

console.log('lib/tool-groups.js: host wiring assertions passed (DSH 0.3 tools contract)')
