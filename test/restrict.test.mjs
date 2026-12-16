// 会话工具策略测试：用模拟的 DSH 0.3 tools 服务（getAll / register / restrict / guard）
// 验证按会话禁用 OpenViking / Web Tools 的工具限制。
//
// 覆盖的核心行为：
// - 可选第三参数 policies 按 agent.session.id 同步读取；未知会话抛错时按全部禁用处理；
// - mcp__openviking__ / mcp__web_tools__ 前缀独立限制，不受分组优先级影响；
// - 混合分组（同一组里既有被禁工具，也有其他工具）只隐藏被禁前缀，其余保持原行为；
// - 按需展开、恢复对话重放、动态注册都不能解除限制；
// - 执行时再次校验策略，策略保存后尚未 syncAll 的窗口内也不能调用被禁工具；
// - 不同会话的限制互相隔离，释放 agent 后 guard 与 deny 一并解除。
import assert from 'node:assert/strict'
import { normalizeGroups } from '../lib/config.js'
import { ToolGroupController } from '../lib/tool-groups.js'

const sorted = (names) => [...names].sort()

const TOOL_NAMES = [
  'read',
  'todo_write',
  'web_search',
  'net_search',
  'misc_hidden',
  'mcp__openviking__search',
  'mcp__openviking__read',
  'mcp__web_tools__search',
  'mcp__web_tools__fetch',
  'mcp__openviking_extra__read',
]

/**
 * 造一个最小但贴近真实契约的模拟宿主。
 *
 * - 全局工具用 bodyCalls 计数，只有真正被调用时才 +1；
 * - 每个 agent 作用域独立保存限制层、入口工具与 guard；
 * - restrict/register/undo 与真实宿主一样同步触发 tools/change → controller.syncAll()；
 * - execute 先看可见性（被限制的工具不可见 → UNKNOWN_TOOL），再按序跑 guard，最后才调工具体。
 * @param {unknown} config 工具箱分组配置。
 * @param {{ policy?: boolean, names?: string[], faults?: { guard?: string, scopePlugin?: string } }} [options]
 */
function makeWorld(config, { policy = true, names = TOOL_NAMES, faults = {} } = {}) {
  const { groups, errors } = normalizeGroups(config)
  assert.deepEqual(errors, [], '测试配置必须能通过归一化')
  // 故障注入：测试安装环节失败时是否失败关闭，以及普通分组在无隐私限制时是否保持旧行为。
  // guard: 'ok' | 'missing'（创建 agent 时不提供该方法）| 'throw'
  // scopePlugin: 'ok' | 'throw'（同步抛错）| 'reject'（返回 rejected Promise）| 'nonThenable'
  const faultState = { guard: faults.guard ?? 'ok', scopePlugin: faults.scopePlugin ?? 'ok' }

  const globalNames = [...names]
  const bodyCalls = new Map(globalNames.map((name) => [name, 0]))
  /** @type {Map<string, object>} */
  const snapshots = new Map()
  const warnings = []
  /** @type {Map<object, object>} */
  const agents = new Map()
  let controller

  const emitChange = () => {
    if (controller !== undefined) controller.syncAll()
  }

  const policies = {
    get(sessionId) {
      if (!snapshots.has(sessionId)) throw new Error(`unknown session: ${String(sessionId)}`)
      return snapshots.get(sessionId)
    },
  }

  const hostCtx = {
    get(key) {
      if (key === 'logger') return { warn: (line) => warnings.push(line) }
      if (key === 'agents') return { list: () => [] }
      return undefined
    },
  }

  const createAgent = (id, { sessionId = id, events = [] } = {}) => {
    const state = {
      restrictions: new Set(),
      registered: new Map(),
      guards: new Set(),
      disposers: new Set(),
      restrictCalls: 0,
    }
    const denied = () => {
      const out = new Set()
      for (const layer of state.restrictions) for (const name of layer) out.add(name)
      return out
    }
    const track = (cleanup) => {
      let done = false
      const dispose = () => {
        if (done) return
        done = true
        state.disposers.delete(dispose)
        cleanup()
      }
      state.disposers.add(dispose)
      return dispose
    }
    const scopedTools = {
      getAll() {
        return globalNames.map((name) => ({ name }))
      },
      register(definition) {
        state.registered.set(definition.name, definition)
        emitChange()
        return track(() => {
          if (state.registered.get(definition.name) === definition) state.registered.delete(definition.name)
        })
      },
      restrict(filter) {
        if (!Array.isArray(filter?.deny)) throw new Error('restrict() 必须收到 deny 数组')
        state.restrictCalls += 1
        const layer = new Set(filter.deny)
        state.restrictions.add(layer)
        emitChange()
        return track(() => {
          state.restrictions.delete(layer)
          emitChange()
        })
      },
    }
    if (faultState.guard !== 'missing') {
      scopedTools.guard = (guard) => {
        if (faultState.guard === 'throw') throw new Error('simulated tools.guard install failure')
        if (typeof guard !== 'function') throw new Error('guard() 必须收到函数')
        state.guards.add(guard)
        return track(() => {
          state.guards.delete(guard)
        })
      }
    }
    const scopeCtx = {
      tools: scopedTools,
      effect(fn) {
        const cleanup = fn()
        return typeof cleanup === 'function' ? track(cleanup) : () => {}
      },
      plugin(candidate) {
        if (faultState.scopePlugin === 'throw') throw new Error('simulated scope.plugin sync failure')
        if (faultState.scopePlugin === 'reject') return Promise.reject(new Error('simulated scope.plugin async failure'))
        if (faultState.scopePlugin === 'nonThenable') return undefined
        try {
          candidate.apply(scopeCtx)
        } catch (error) {
          return Promise.reject(error)
        }
        // 真实 Cordis fiber 是 thenable 且带 dispose()；这里用带 dispose 的原生 Promise 模拟。
        const fiber = Promise.resolve()
        fiber.dispose = () => {
          for (const dispose of [...state.disposers]) dispose()
        }
        return fiber
      },
    }
    const agent = { id, session: { id: sessionId, snapshotEvents: () => events }, ctx: scopeCtx }
    agents.set(agent, { state, denied })
    return agent
  }

  const setPolicy = (sessionId, flags) => {
    snapshots.set(sessionId, {
      locked: flags.locked === true,
      disableOpenViking: flags.disableOpenViking === true,
      disableWebTools: flags.disableWebTools === true,
    })
  }

  const visible = (agent) => {
    const { state, denied } = agents.get(agent)
    const blocked = denied()
    const names = globalNames.filter((name) => !blocked.has(name))
    for (const name of state.registered.keys()) if (!names.includes(name)) names.push(name)
    return names.sort()
  }

  const execute = async (agent, name, args = {}) => {
    const { state, denied } = agents.get(agent)
    const own = state.registered.get(name)
    const isAllowedGlobal = bodyCalls.has(name) && !denied().has(name)
    if (own === undefined && !isAllowedGlobal) {
      return { isError: true, error: `UNKNOWN_TOOL ${name}` }
    }
    const exec = { name, agent, arguments: args }
    for (const guard of [...state.guards]) {
      let denial
      try {
        denial = guard(exec)
      } catch (error) {
        return { isError: true, error: error instanceof Error ? error.message : String(error) }
      }
      if (denial !== undefined) {
        const reason = typeof denial === 'string' ? denial : (denial?.reason ?? String(denial))
        return { isError: true, error: reason }
      }
    }
    if (own !== undefined) {
      try {
        return { isError: false, value: await own.execute(args, exec) }
      } catch (error) {
        return { isError: true, error: error instanceof Error ? error.message : String(error) }
      }
    }
    bodyCalls.set(name, bodyCalls.get(name) + 1)
    return { isError: false, value: { ok: true } }
  }

  controller = new ToolGroupController(hostCtx, groups, policy ? policies : undefined)

  return {
    controller,
    warnings,
    faults: faultState,
    createAgent,
    setPolicy,
    clearPolicy: (sessionId) => snapshots.delete(sessionId),
    registerGlobalTool(name) {
      if (!globalNames.includes(name)) globalNames.push(name)
      if (!bodyCalls.has(name)) bodyCalls.set(name, 0)
      emitChange()
    },
    visible,
    deniedNames: (agent) => [...agents.get(agent).denied()].sort(),
    registered: (agent, name) => agents.get(agent).state.registered.get(name),
    restrictCalls: (agent) => agents.get(agent).state.restrictCalls,
    guardCount: (agent) => agents.get(agent).state.guards.size,
    globalNames: () => [...globalNames].sort(),
    bodyCalls: (name) => bodyCalls.get(name) ?? 0,
    execute,
  }
}

// ── 1. 四种策略组合：策略前缀独立于分组；open 组也保不住被禁工具 ──────────────────
{
  const PROTECT_CONFIG = [
    // open 组先把所有 mcp__ 工具保护起来（不隐藏），策略仍必须独立禁用对应前缀。
    { id: 'mcp_open', tools_regex: '^mcp__', description: '', status: 'open' },
    { id: 'misc', tools_regex: '^misc_', description: '', status: 'close' },
  ]

  const ALL_VISIBLE = [
    'read',
    'todo_write',
    'web_search',
    'net_search',
    'mcp__openviking__search',
    'mcp__openviking__read',
    'mcp__web_tools__search',
    'mcp__web_tools__fetch',
    'mcp__openviking_extra__read',
  ]

  const cases = [
    {
      label: '两个开关都关闭：全部按原分组行为',
      flags: { disableOpenViking: false, disableWebTools: false },
      expected: ALL_VISIBLE,
    },
    {
      label: '只禁用 OpenViking',
      flags: { disableOpenViking: true, disableWebTools: false },
      expected: [
        'read',
        'todo_write',
        'web_search',
        'net_search',
        'mcp__web_tools__search',
        'mcp__web_tools__fetch',
        'mcp__openviking_extra__read',
      ],
    },
    {
      label: '只禁用 Web Tools',
      flags: { disableOpenViking: false, disableWebTools: true },
      expected: [
        'read',
        'todo_write',
        'web_search',
        'net_search',
        'mcp__openviking__search',
        'mcp__openviking__read',
        'mcp__openviking_extra__read',
      ],
    },
    {
      label: '同时禁用两个前缀',
      flags: { disableOpenViking: true, disableWebTools: true },
      expected: ['read', 'todo_write', 'web_search', 'net_search', 'mcp__openviking_extra__read'],
    },
  ]

  for (const [index, entry] of cases.entries()) {
    const world = makeWorld(PROTECT_CONFIG)
    const sessionId = `session-${index}`
    world.setPolicy(sessionId, entry.flags)
    const agent = world.createAgent(`agent-${index}`, { sessionId })
    await world.controller.applyTo(agent)

    assert.deepEqual(world.warnings, [], `${entry.label}: 不应有诊断警告`)
    assert.deepEqual(world.visible(agent), sorted(entry.expected), `${entry.label}: 可见工具不符`)
    // 策略不能改动全局注册表。
    assert.deepEqual(world.globalNames(), sorted(TOOL_NAMES), `${entry.label}: 全局工具注册表不应变化`)

    for (const name of TOOL_NAMES) {
      const allowed = entry.expected.includes(name)
      const result = await world.execute(agent, name)
      if (allowed) {
        assert.equal(result.isError, false, `${entry.label}: ${name} 应保持可调用`)
        assert.equal(world.bodyCalls(name), 1, `${entry.label}: ${name} 的工具体应执行一次`)
      } else {
        assert.equal(result.isError, true, `${entry.label}: ${name} 不可调用`)
        assert.equal(world.bodyCalls(name), 0, `${entry.label}: ${name} 的工具体不应执行`)
      }
    }
  }
}

// ── 2. 混合 request 分组：展开后只放出策略允许的工具；四种组合都成立 ───────────────
{
  const MIXED_CONFIG = [
    {
      id: 'net',
      tools_regex: '^mcp__(?:openviking|web_tools)__|^net_',
      description: 'Network and memory tools',
      status: 'request',
    },
    { id: 'misc', tools_regex: '^misc_', description: '', status: 'close' },
  ]
  const BASE_VISIBLE = ['read', 'todo_write', 'web_search', 'mcp__openviking_extra__read', 'net']
  const OPENVIKING_TOOLS = ['mcp__openviking__search', 'mcp__openviking__read']
  const WEB_TOOLS = ['mcp__web_tools__search', 'mcp__web_tools__fetch']
  const NET_TOOLS = ['net_search']

  const cases = [
    {
      label: '全开',
      flags: { disableOpenViking: false, disableWebTools: false },
      groupTools: [...OPENVIKING_TOOLS, ...WEB_TOOLS, ...NET_TOOLS],
    },
    {
      label: '禁用 OpenViking',
      flags: { disableOpenViking: true, disableWebTools: false },
      groupTools: [...WEB_TOOLS, ...NET_TOOLS],
    },
    {
      label: '禁用 Web Tools',
      flags: { disableOpenViking: false, disableWebTools: true },
      groupTools: [...OPENVIKING_TOOLS, ...NET_TOOLS],
    },
    {
      label: '两者都禁用',
      flags: { disableOpenViking: true, disableWebTools: true },
      groupTools: [...NET_TOOLS],
    },
  ]

  for (const [index, entry] of cases.entries()) {
    const world = makeWorld(MIXED_CONFIG)
    const sessionId = `mixed-session-${index}`
    world.setPolicy(sessionId, entry.flags)
    const agent = world.createAgent(`mixed-agent-${index}`, { sessionId })
    await world.controller.applyTo(agent)

    // 展开前：整组（含普通 net_ 与两个 MCP 前缀）都在入口后面。
    assert.deepEqual(world.visible(agent), sorted(BASE_VISIBLE), `${entry.label}: 展开前可见工具不符`)

    const gateway = await world.execute(agent, 'net')
    assert.equal(gateway.isError, false, `${entry.label}: 入口工具应可调用`)
    assert.deepEqual(
      gateway.value,
      { group: 'net', tools: sorted(entry.groupTools) },
      `${entry.label}: 入口工具只应列出策略允许的本组工具`,
    )

    const expected = [...BASE_VISIBLE, ...entry.groupTools]
    assert.deepEqual(world.visible(agent), sorted(expected), `${entry.label}: 展开后可见工具不符`)

    for (const name of TOOL_NAMES) {
      const allowed = expected.includes(name)
      const result = await world.execute(agent, name)
      if (allowed) {
        assert.equal(result.isError, false, `${entry.label}: ${name} 展开后应可调用`)
        assert.equal(world.bodyCalls(name), 1, `${entry.label}: ${name} 的工具体应执行一次`)
      } else {
        assert.equal(result.isError, true, `${entry.label}: ${name} 应不可调用`)
        assert.equal(world.bodyCalls(name), 0, `${entry.label}: ${name} 的工具体不应执行`)
      }
    }
    assert.deepEqual(world.warnings, [], `${entry.label}: 不应有诊断警告`)
  }
}

// ── 3. 动态注册与恢复重放不能解除限制；混合分组新工具按策略正常出现 ────────────────
{
  const MIXED_CONFIG = [
    {
      id: 'net',
      tools_regex: '^mcp__(?:openviking|web_tools)__|^net_',
      description: 'Network and memory tools',
      status: 'request',
    },
    { id: 'misc', tools_regex: '^misc_', description: '', status: 'close' },
  ]

  const world = makeWorld(MIXED_CONFIG)
  world.setPolicy('dyn-session', { disableOpenViking: true, disableWebTools: false })
  const agent = world.createAgent('dyn-agent', { sessionId: 'dyn-session' })
  await world.controller.applyTo(agent)
  const revealed = await world.execute(agent, 'net')
  assert.equal(revealed.isError, false)
  assert.deepEqual(revealed.value, {
    group: 'net',
    tools: sorted(['mcp__web_tools__fetch', 'mcp__web_tools__search', 'net_search']),
  })

  // 延迟注册：被禁前缀的工具出现后仍然不可见、不可调用。
  world.registerGlobalTool('mcp__openviking__late')
  assert.equal(world.visible(agent).includes('mcp__openviking__late'), false)
  const lateDenied = await world.execute(agent, 'mcp__openviking__late')
  assert.equal(lateDenied.isError, true)
  assert.equal(world.bodyCalls('mcp__openviking__late'), 0)

  // 同组里普通工具延迟注册：已展开的组正常工作。
  world.registerGlobalTool('net_late')
  assert.ok(world.visible(agent).includes('net_late'))
  const lateAllowed = await world.execute(agent, 'net_late')
  assert.equal(lateAllowed.isError, false)
  assert.equal(world.bodyCalls('net_late'), 1)

  // 未被策略禁用的前缀工具延迟注册：跟随混合分组的展开状态。
  world.registerGlobalTool('mcp__web_tools__late')
  assert.ok(world.visible(agent).includes('mcp__web_tools__late'))
  const lateWeb = await world.execute(agent, 'mcp__web_tools__late')
  assert.equal(lateWeb.isError, false)
  assert.equal(world.bodyCalls('mcp__web_tools__late'), 1)

  // 形似但前缀不完全匹配的名字不受策略影响。
  world.registerGlobalTool('mcp__openviking_extra__late')
  assert.ok(world.visible(agent).includes('mcp__openviking_extra__late'))
  const nearMiss = await world.execute(agent, 'mcp__openviking_extra__late')
  assert.equal(nearMiss.isError, false)

  // 动态注册进 close 分组仍按原行为隐藏。
  world.registerGlobalTool('misc_late')
  assert.equal(world.visible(agent).includes('misc_late'), false)
  assert.equal((await world.execute(agent, 'misc_late')).isError, true)
  assert.equal(world.bodyCalls('misc_late'), 0)

  // 入口工具下一次调用应反映最新认领表，且仍不含被策略禁用的工具。
  const again = await world.execute(agent, 'net')
  assert.deepEqual(again.value, {
    group: 'net',
    tools: sorted(['mcp__web_tools__fetch', 'mcp__web_tools__search', 'mcp__web_tools__late', 'net_late', 'net_search']),
  })
  assert.equal(again.value.tools.some((name) => name.startsWith('mcp__openviking__')), false)
  assert.deepEqual(world.warnings, [])

  // 恢复：日志里已有入口工具调用（组已展开），两个前缀都被禁用时仍只放出普通 net_ 工具。
  const resumedWorld = makeWorld(MIXED_CONFIG)
  resumedWorld.setPolicy('resume-session', { disableOpenViking: true, disableWebTools: true })
  const resumed = resumedWorld.createAgent('resumed-agent', {
    sessionId: 'resume-session',
    events: [{ type: 'tool/call', data: { turn: 1, step: 1, callId: 'call-0', name: 'net', arguments: '{}' } }],
  })
  await resumedWorld.controller.applyTo(resumed)
  assert.deepEqual(
    resumedWorld.visible(resumed),
    sorted(['read', 'todo_write', 'web_search', 'mcp__openviking_extra__read', 'net', 'net_search']),
  )
  assert.equal((await resumedWorld.execute(resumed, 'net_search')).isError, false)
  assert.equal((await resumedWorld.execute(resumed, 'mcp__openviking__read')).isError, true)
  assert.equal((await resumedWorld.execute(resumed, 'mcp__web_tools__fetch')).isError, true)
  assert.equal(resumedWorld.bodyCalls('mcp__openviking__read'), 0)
  assert.equal(resumedWorld.bodyCalls('mcp__web_tools__fetch'), 0)
  assert.deepEqual(resumedWorld.warnings, [])
}

// ── 4. 执行时校验：策略已保存但尚未 syncAll 的窗口里也必须拒绝 ─────────────────────
{
  const world = makeWorld([{ id: 'misc', tools_regex: '^misc_', description: '', status: 'close' }])
  world.setPolicy('live-session', { disableOpenViking: false, disableWebTools: false })
  const agent = world.createAgent('live-agent', { sessionId: 'live-session' })
  await world.controller.applyTo(agent)
  assert.equal(world.guardCount(agent), 1, '应在 agent 作用域注册执行时 guard')
  assert.ok(world.visible(agent).includes('mcp__openviking__search'))
  assert.ok(world.visible(agent).includes('mcp__web_tools__fetch'))

  // 模拟用户保存了「禁用 OpenViking」，但 index.js 还没调用 syncAll：旧 schema 仍可见。
  world.setPolicy('live-session', { disableOpenViking: true, disableWebTools: false })
  assert.ok(world.visible(agent).includes('mcp__openviking__search'), 'syncAll 前模拟的是旧可见性')
  const staleCall = await world.execute(agent, 'mcp__openviking__search')
  assert.equal(staleCall.isError, true, '策略保存后即使还没 syncAll，调用也必须被 guard 拒绝')
  assert.match(String(staleCall.error), /disabled|session policy/i)
  assert.equal(world.bodyCalls('mcp__openviking__search'), 0)
  // 未禁用的前缀与其他工具照常可用。
  assert.equal((await world.execute(agent, 'mcp__web_tools__fetch')).isError, false)
  assert.equal((await world.execute(agent, 'read')).isError, false)
  assert.equal(world.bodyCalls('mcp__web_tools__fetch'), 1)

  world.controller.syncAll()
  assert.equal(world.visible(agent).includes('mcp__openviking__search'), false)
  assert.equal(world.visible(agent).includes('mcp__openviking__read'), false)
  assert.ok(world.visible(agent).includes('mcp__web_tools__fetch'))
  const hiddenCall = await world.execute(agent, 'mcp__openviking__search')
  assert.equal(hiddenCall.isError, true)
  assert.equal(world.bodyCalls('mcp__openviking__search'), 0)
  assert.deepEqual(world.warnings, [])

  // 锁定前把开关改回允许：syncAll 应撤销 deny，工具恢复可见可调用。
  world.setPolicy('live-session', { disableOpenViking: false, disableWebTools: false })
  world.controller.syncAll()
  assert.ok(world.visible(agent).includes('mcp__openviking__search'))
  const reenabled = await world.execute(agent, 'mcp__openviking__search')
  assert.equal(reenabled.isError, false)
  assert.equal(world.bodyCalls('mcp__openviking__search'), 1)

  // 读取策略抛错：执行时按 fail-closed 处理，未禁用的前缀也不能调用。
  world.clearPolicy('live-session')
  const readErrorCall = await world.execute(agent, 'mcp__web_tools__fetch')
  assert.equal(readErrorCall.isError, true, '策略读取出错时执行时必须 fail-closed')
  assert.equal(world.bodyCalls('mcp__web_tools__fetch'), 1, '被拒绝的调用不应增加工具体计数')
  const readBefore = world.bodyCalls('read')
  assert.equal((await world.execute(agent, 'read')).isError, false, '其他工具不受策略读取错误影响')
  assert.equal(world.bodyCalls('read'), readBefore + 1)

  world.controller.syncAll()
  assert.equal(world.visible(agent).includes('mcp__openviking__search'), false)
  assert.equal(world.visible(agent).includes('mcp__web_tools__fetch'), false)
  assert.equal(world.visible(agent).includes('read'), true)
  assert.ok(world.warnings.length > 0, '读取策略失败应留下诊断')
  assert.ok(world.warnings.every((line) => line.startsWith('[toolbox]')))

  // 策略重新可读并同步后，按新快照恢复限制。
  world.setPolicy('live-session', { disableOpenViking: false, disableWebTools: true })
  world.controller.syncAll()
  assert.ok(world.visible(agent).includes('mcp__openviking__search'))
  assert.equal(world.visible(agent).includes('mcp__web_tools__fetch'), false)
  assert.equal((await world.execute(agent, 'mcp__openviking__search')).isError, false)
  assert.equal(world.bodyCalls('mcp__openviking__search'), 2)
}

// ── 5. 未知会话：按全部禁用处理，保存后可恢复；会话 ID 取 agent.session.id ────────────
{
  const world = makeWorld([{ id: 'misc', tools_regex: '^misc_', description: '', status: 'close' }])
  // 策略表里还没有这个会话；agent.id 与 session.id 故意不同，确认按 session.id 读取。
  const agent = world.createAgent('new-agent', { sessionId: 'new-session' })
  await world.controller.applyTo(agent)

  assert.equal(world.guardCount(agent), 1)
  assert.ok(world.warnings.length > 0, '未知会话应记录诊断')
  assert.deepEqual(
    world.visible(agent),
    sorted(['read', 'todo_write', 'web_search', 'net_search', 'mcp__openviking_extra__read']),
  )
  for (const name of ['mcp__openviking__search', 'mcp__web_tools__search', 'mcp__openviking__read', 'mcp__web_tools__fetch']) {
    const result = await world.execute(agent, name)
    assert.equal(result.isError, true, `未知会话时 ${name} 必须不可调用`)
    assert.equal(world.bodyCalls(name), 0)
  }
  assert.equal((await world.execute(agent, 'read')).isError, false)

  // 保存默认策略（两个开关都不勾选）后同步，前缀工具恢复。
  world.setPolicy('new-session', { disableOpenViking: false, disableWebTools: false })
  world.controller.syncAll()
  for (const name of ['mcp__openviking__search', 'mcp__web_tools__search', 'mcp__openviking__read', 'mcp__web_tools__fetch']) {
    assert.ok(world.visible(agent).includes(name), `保存后 ${name} 应可见`)
    assert.equal((await world.execute(agent, name)).isError, false, `保存后 ${name} 应可调用`)
  }

  // 保存为禁用 Web：OpenViking 仍可调用，Web 前缀立即被 guard 拒绝。
  world.setPolicy('new-session', { disableOpenViking: false, disableWebTools: true })
  const before = world.bodyCalls('mcp__web_tools__search')
  assert.equal((await world.execute(agent, 'mcp__web_tools__search')).isError, true)
  assert.equal(world.bodyCalls('mcp__web_tools__search'), before)
  world.controller.syncAll()
  assert.equal(world.visible(agent).includes('mcp__web_tools__search'), false)
  assert.ok(world.visible(agent).includes('mcp__openviking__search'))
}

// ── 6. 并行会话隔离：每个 agent 只受自己的策略约束 ────────────────────────────────
{
  const MIXED_CONFIG = [
    {
      id: 'net',
      tools_regex: '^mcp__(?:openviking|web_tools)__|^net_',
      description: 'Network and memory tools',
      status: 'request',
    },
    { id: 'misc', tools_regex: '^misc_', description: '', status: 'close' },
  ]
  const world = makeWorld(MIXED_CONFIG)
  world.setPolicy('sess-a', { disableOpenViking: true, disableWebTools: false })
  world.setPolicy('sess-b', { disableOpenViking: false, disableWebTools: true })
  const a = world.createAgent('agent-a', { sessionId: 'sess-a' })
  const b = world.createAgent('agent-b', { sessionId: 'sess-b' })
  await Promise.all([world.controller.applyTo(a), world.controller.applyTo(b)])
  assert.equal(world.controller.activeCount, 2)

  assert.equal((await world.execute(a, 'net')).isError, false)
  assert.equal((await world.execute(b, 'net')).isError, false)

  const base = ['read', 'todo_write', 'web_search', 'mcp__openviking_extra__read', 'net']
  const visibleA = [...base, 'net_search', 'mcp__web_tools__search', 'mcp__web_tools__fetch']
  const visibleB = [...base, 'net_search', 'mcp__openviking__search', 'mcp__openviking__read']
  assert.deepEqual(world.visible(a), sorted(visibleA))
  assert.deepEqual(world.visible(b), sorted(visibleB))

  // 两个会话并行调用同一批工具：A 拒绝 OpenViking、B 拒绝 Web Tools，互不影响。
  const [aOv, bOv, aWeb, bWeb] = await Promise.all([
    world.execute(a, 'mcp__openviking__search'),
    world.execute(b, 'mcp__openviking__search'),
    world.execute(a, 'mcp__web_tools__search'),
    world.execute(b, 'mcp__web_tools__search'),
  ])
  assert.equal(aOv.isError, true)
  assert.equal(bOv.isError, false)
  assert.equal(aWeb.isError, false)
  assert.equal(bWeb.isError, true)
  assert.equal(world.bodyCalls('mcp__openviking__search'), 1)
  assert.equal(world.bodyCalls('mcp__web_tools__search'), 1)

  // 只保存并同步 A 的新策略（Web 也禁用）：B 的可见性与调用能力保持不变。
  world.setPolicy('sess-a', { disableOpenViking: true, disableWebTools: true })
  world.controller.syncAll()
  assert.deepEqual(world.visible(a), sorted([...base, 'net_search']))
  assert.deepEqual(world.visible(b), sorted(visibleB))
  assert.equal((await world.execute(a, 'mcp__web_tools__fetch')).isError, true)
  assert.equal(world.bodyCalls('mcp__web_tools__fetch'), 0)
  assert.equal((await world.execute(b, 'mcp__web_tools__fetch')).isError, true, 'B 本来就禁用了 Web Tools')
  assert.equal((await world.execute(b, 'mcp__openviking__read')).isError, false)
  assert.equal(world.bodyCalls('mcp__openviking__read'), 1)
  assert.deepEqual(world.warnings, [])
}

// ── 7. 没有配置任何分组时策略仍生效；延迟注册也被拦截 ─────────────────────────────
{
  const world = makeWorld([])
  world.setPolicy('empty-session', { disableOpenViking: true, disableWebTools: true })
  const agent = world.createAgent('empty-agent', { sessionId: 'empty-session' })
  await world.controller.applyTo(agent)

  assert.equal(world.controller.activeCount, 1, '有策略时即使没有分组也必须挂载')
  assert.equal(world.guardCount(agent), 1)
  assert.deepEqual(
    world.visible(agent),
    sorted(['read', 'todo_write', 'web_search', 'net_search', 'misc_hidden', 'mcp__openviking_extra__read']),
  )
  assert.equal((await world.execute(agent, 'mcp__openviking__search')).isError, true)
  assert.equal((await world.execute(agent, 'mcp__web_tools__fetch')).isError, true)
  assert.equal((await world.execute(agent, 'misc_hidden')).isError, false, '没有 close 分组时普通工具照常')

  world.registerGlobalTool('mcp__openviking__after')
  world.registerGlobalTool('mcp__web_tools__after')
  world.registerGlobalTool('plain_after')
  assert.equal(world.visible(agent).includes('mcp__openviking__after'), false)
  assert.equal(world.visible(agent).includes('mcp__web_tools__after'), false)
  assert.ok(world.visible(agent).includes('plain_after'))
  assert.equal((await world.execute(agent, 'mcp__openviking__after')).isError, true)
  assert.equal((await world.execute(agent, 'mcp__web_tools__after')).isError, true)
  assert.equal(world.bodyCalls('mcp__openviking__after'), 0)
  assert.equal(world.bodyCalls('mcp__web_tools__after'), 0)
  assert.equal((await world.execute(agent, 'plain_after')).isError, false)
  assert.deepEqual(world.warnings, [])
}

// ── 8. 旧构造方式兼容，以及卸载后 guard / deny 一并解除 ────────────────────────────
{
  // 不传 policies 且没有分组：保持旧行为，不挂任何东西。
  const legacy = makeWorld([], { policy: false })
  const legacyAgent = legacy.createAgent('legacy-agent')
  const applied = legacy.controller.applyTo(legacyAgent)
  assert.equal(applied, undefined)
  assert.equal(legacy.controller.activeCount, 0)
  assert.equal(legacy.guardCount(legacyAgent), 0)
  assert.deepEqual(legacy.visible(legacyAgent), sorted(TOOL_NAMES))
  assert.equal((await legacy.execute(legacyAgent, 'mcp__openviking__search')).isError, false)

  // 不传 policies 但有分组：只按分组行为工作，不注册策略 guard。
  const legacyGroups = makeWorld(
    [
      { id: 'web', tools_regex: '^mcp__web_tools__', description: 'Web tools', status: 'request' },
      { id: 'misc', tools_regex: '^misc_', description: '', status: 'close' },
    ],
    { policy: false },
  )
  const legacyAgent2 = legacyGroups.createAgent('legacy-agent-2')
  await legacyGroups.controller.applyTo(legacyAgent2)
  assert.equal(legacyGroups.guardCount(legacyAgent2), 0, '没有策略时不应注册 guard')
  assert.equal(legacyGroups.visible(legacyAgent2).includes('mcp__web_tools__search'), false)
  assert.equal(legacyGroups.visible(legacyAgent2).includes('mcp__openviking__search'), true)
  assert.deepEqual(legacyGroups.warnings, [])

  // 有策略的控制器 dispose 后：限制与 guard 随作用域 effect 解除。
  const world = makeWorld([{ id: 'misc', tools_regex: '^misc_', description: '', status: 'close' }])
  world.setPolicy('dispose-session', { disableOpenViking: true, disableWebTools: false })
  const agent = world.createAgent('dispose-agent', { sessionId: 'dispose-session' })
  await world.controller.applyTo(agent)
  assert.equal(world.visible(agent).includes('mcp__openviking__search'), false)
  assert.equal((await world.execute(agent, 'mcp__openviking__search')).isError, true)
  assert.equal(world.bodyCalls('mcp__openviking__search'), 0)

  world.controller.dispose()
  assert.equal(world.controller.activeCount, 0)
  assert.equal(world.guardCount(agent), 0)
  assert.ok(world.visible(agent).includes('mcp__openviking__search'), '卸载后不应残留 deny 限制')
  assert.equal((await world.execute(agent, 'mcp__openviking__search')).isError, false)
  assert.equal(world.bodyCalls('mcp__openviking__search'), 1)
  assert.equal((await world.execute(agent, 'mcp__web_tools__search')).isError, false, '未禁用的工具不受影响')
}

// ── 9. 纯策略前缀 request 分组：完全禁用时移除/不注册入口，恢复允许时重挂 ────────────
{
  const PURE_CONFIG = [
    { id: 'memory', tools_regex: '^mcp__openviking__', description: 'Memory tools', status: 'request' },
    { id: 'web', tools_regex: '^mcp__web_tools__', description: 'Web tools', status: 'request' },
  ]
  const ORDINARY_VISIBLE = [
    'read',
    'todo_write',
    'web_search',
    'net_search',
    'misc_hidden',
    'mcp__openviking_extra__read',
  ]

  const world = makeWorld(PURE_CONFIG)
  world.setPolicy('pure-session', { disableOpenViking: true, disableWebTools: false })
  const agent = world.createAgent('pure-agent', { sessionId: 'pure-session' })
  await world.controller.applyTo(agent)

  // 初始就完全命中被禁用的工具：memory 入口不注册；未禁用的 web 入口照常注册。
  assert.equal(world.registered(agent, 'memory'), undefined, '纯禁用分组不应注册入口')
  assert.equal(world.registered(agent, 'web') !== undefined, true, '未禁用的 request 分组入口应保持注册')
  assert.deepEqual(world.visible(agent), sorted([...ORDINARY_VISIBLE, 'web']))
  assert.equal((await world.execute(agent, 'memory')).isError, true, '未注册的入口不可调用')
  const webReveal = await world.execute(agent, 'web')
  assert.equal(webReveal.isError, false)
  assert.deepEqual(webReveal.value, {
    group: 'web',
    tools: sorted(['mcp__web_tools__fetch', 'mcp__web_tools__search']),
  })
  assert.equal((await world.execute(agent, 'mcp__openviking__search')).isError, true)
  assert.equal(world.bodyCalls('mcp__openviking__search'), 0)
  assert.deepEqual(world.warnings, [])

  // 恢复允许 OpenViking：入口重新挂上，展开前工具仍按 request 语义隐藏。
  world.setPolicy('pure-session', { disableOpenViking: false, disableWebTools: false })
  world.controller.syncAll()
  assert.notEqual(world.registered(agent, 'memory'), undefined, '恢复允许后应重新注册入口')
  const allowedVisible = sorted([...ORDINARY_VISIBLE, 'memory', 'web', 'mcp__web_tools__fetch', 'mcp__web_tools__search'])
  assert.deepEqual(world.visible(agent), allowedVisible)
  assert.equal(world.visible(agent).includes('mcp__openviking__search'), false, '未展开的入口不应提前放出工具')
  const memoryReveal = await world.execute(agent, 'memory')
  assert.equal(memoryReveal.isError, false)
  assert.deepEqual(memoryReveal.value, {
    group: 'memory',
    tools: sorted(['mcp__openviking__read', 'mcp__openviking__search']),
  })
  assert.deepEqual(
    world.visible(agent),
    sorted([...allowedVisible, 'mcp__openviking__search', 'mcp__openviking__read']),
  )
  assert.equal((await world.execute(agent, 'mcp__openviking__search')).isError, false)
  assert.equal(world.bodyCalls('mcp__openviking__search'), 1)

  // 已展开的纯禁用分组再次被禁用：入口应被移除，已展开也不能绕过策略。
  world.setPolicy('pure-session', { disableOpenViking: true, disableWebTools: false })
  world.controller.syncAll()
  assert.equal(world.registered(agent, 'memory'), undefined, '入口应随策略禁用被移除')
  assert.deepEqual(world.visible(agent), sorted([...ORDINARY_VISIBLE, 'web', 'mcp__web_tools__fetch', 'mcp__web_tools__search']))
  assert.equal((await world.execute(agent, 'memory')).isError, true)
  assert.equal((await world.execute(agent, 'mcp__openviking__read')).isError, true)
  assert.equal(world.bodyCalls('mcp__openviking__read'), 0)
  assert.equal((await world.execute(agent, 'mcp__web_tools__search')).isError, false, '未禁用的分组不受影响')

  // 再次恢复允许：入口重挂；之前已经展开过的分组工具恢复可见。
  world.setPolicy('pure-session', { disableOpenViking: false, disableWebTools: false })
  world.controller.syncAll()
  assert.notEqual(world.registered(agent, 'memory'), undefined)
  assert.ok(world.visible(agent).includes('memory'))
  assert.ok(world.visible(agent).includes('mcp__openviking__read'))
  assert.equal((await world.execute(agent, 'mcp__openviking__read')).isError, false)
  assert.equal(world.bodyCalls('mcp__openviking__read'), 1)
  // 重复同步不应重复注册同名入口。
  world.controller.syncAll()
  assert.equal(world.visible(agent).filter((name) => name === 'memory').length, 1)
  assert.deepEqual(world.warnings, [])
}

// ── 10. 从未命中任何工具的空 request 组保持原有入口行为；后来命中纯禁用工具才移除 ───────
{
  const EMPTY_CONFIG = [
    { id: 'empty', tools_regex: '^never_', description: 'Nothing matches yet', status: 'request' },
    { id: 'late_memory', tools_regex: '^mcp__openviking__late_', description: 'Late memory tools', status: 'request' },
  ]
  const world = makeWorld(EMPTY_CONFIG)
  world.setPolicy('empty-session', { disableOpenViking: true, disableWebTools: true })
  const agent = world.createAgent('empty-agent', { sessionId: 'empty-session' })
  await world.controller.applyTo(agent)

  // 两个分组此刻都没有命中任何工具：即使策略禁用开关打开，也保留原来的空入口行为。
  assert.notEqual(world.registered(agent, 'empty'), undefined, '从未命中的空组入口应保留')
  assert.notEqual(world.registered(agent, 'late_memory'), undefined, '尚未命中工具的分组入口应保留')
  const ordinary = ['read', 'todo_write', 'web_search', 'net_search', 'misc_hidden', 'mcp__openviking_extra__read']
  assert.deepEqual(world.visible(agent), sorted([...ordinary, 'empty', 'late_memory']))
  const emptyReveal = await world.execute(agent, 'empty')
  assert.equal(emptyReveal.isError, false)
  assert.deepEqual(emptyReveal.value, { group: 'empty', tools: [] })
  // 这两个空入口下的 MCP 工具没有分组认领，但策略禁用仍独立生效。
  for (const name of ['mcp__openviking__search', 'mcp__web_tools__fetch']) {
    assert.equal((await world.execute(agent, name)).isError, true)
    assert.equal(world.bodyCalls(name), 0)
  }
  assert.deepEqual(world.warnings, [])

  // 延迟注册一个匹配 late_memory 且被策略禁用的工具：该分组从此不再“空”，入口应被移除。
  world.registerGlobalTool('mcp__openviking__late_tool')
  assert.equal(world.registered(agent, 'late_memory'), undefined, '只命中被禁工具后应移除入口')
  assert.equal(world.visible(agent).includes('late_memory'), false)
  assert.equal(world.visible(agent).includes('mcp__openviking__late_tool'), false)
  assert.notEqual(world.registered(agent, 'empty'), undefined, '仍然从未命中的空组入口不受影响')
  assert.equal((await world.execute(agent, 'late_memory')).isError, true)
  assert.equal((await world.execute(agent, 'mcp__openviking__late_tool')).isError, true)
  assert.equal(world.bodyCalls('mcp__openviking__late_tool'), 0)

  // 恢复允许 OpenViking：late_memory 入口重挂（尚未展开，工具仍隐藏）。
  world.setPolicy('empty-session', { disableOpenViking: false, disableWebTools: true })
  world.controller.syncAll()
  assert.notEqual(world.registered(agent, 'late_memory'), undefined, '恢复允许后入口应重挂')
  assert.ok(world.visible(agent).includes('late_memory'))
  assert.equal(world.visible(agent).includes('mcp__openviking__late_tool'), false)
  const lateReveal = await world.execute(agent, 'late_memory')
  assert.equal(lateReveal.isError, false)
  assert.deepEqual(lateReveal.value, { group: 'late_memory', tools: ['mcp__openviking__late_tool'] })
  assert.ok(world.visible(agent).includes('mcp__openviking__late_tool'))
  assert.equal((await world.execute(agent, 'mcp__openviking__late_tool')).isError, false)
  assert.equal(world.bodyCalls('mcp__openviking__late_tool'), 1)
  // empty 组始终未命中任何工具，入口全程保留。
  assert.notEqual(world.registered(agent, 'empty'), undefined)
  assert.ok(world.visible(agent).includes('empty'))
  assert.deepEqual(world.warnings, [])
}

// ── 11. guard 安装失败：有隐私限制时 fail-closed；没有限制时保持普通分组旧行为 ──────────
{
  const CLOSE_WEB_CONFIG = [
    { id: 'web', tools_regex: '^mcp__web_tools__', description: '', status: 'close' },
  ]
  const ordinaryWithoutWeb = sorted(TOOL_NAMES.filter((name) => !name.startsWith('mcp__web_tools__')))
  const ordinaryWithoutBothPrefixes = sorted(
    TOOL_NAMES.filter(
      (name) => !name.startsWith('mcp__web_tools__') && !name.startsWith('mcp__openviking__'),
    ),
  )

  // (a) 策略要求禁用 OpenViking，但宿主没有 tools.guard：拒绝挂载，不留下半挂载状态。
  {
    const world = makeWorld(CLOSE_WEB_CONFIG, { faults: { guard: 'missing' } })
    world.setPolicy('guard-missing', { disableOpenViking: true, disableWebTools: false })
    const agent = world.createAgent('guard-agent-1', { sessionId: 'guard-missing' })
    await assert.rejects(world.controller.applyTo(agent), /guard|fail-closed|会话策略/i)
    assert.equal(world.controller.activeCount, 0)
    assert.ok(world.warnings.length > 0, '失败关闭必须留下诊断')
    assert.equal(world.guardCount(agent), 0)
    assert.equal(world.registered(agent, 'web'), undefined)
  }

  // (b) tools.guard 安装同步抛错：任一禁用开关打开即拒绝挂载；修复后可重新挂载。
  {
    const world = makeWorld(CLOSE_WEB_CONFIG, { faults: { guard: 'throw' } })
    world.setPolicy('guard-throw', { disableOpenViking: false, disableWebTools: true })
    const agent = world.createAgent('guard-agent-2', { sessionId: 'guard-throw' })
    await assert.rejects(world.controller.applyTo(agent), /guard|fail-closed|会话策略/i)
    assert.equal(world.controller.activeCount, 0)
    assert.ok(world.warnings.length > 0)
    assert.equal(world.guardCount(agent), 0)

    world.faults.guard = 'ok'
    world.warnings.length = 0
    await world.controller.applyTo(agent)
    assert.equal(world.controller.activeCount, 1)
    assert.equal(world.guardCount(agent), 1)
    assert.deepEqual(world.warnings, [])
    assert.deepEqual(world.visible(agent), ordinaryWithoutWeb)
    assert.equal((await world.execute(agent, 'mcp__web_tools__fetch')).isError, true)
    assert.equal(world.bodyCalls('mcp__web_tools__fetch'), 0)
    assert.equal((await world.execute(agent, 'read')).isError, false)
  }

  // (c) 未知会话按全部禁用 fail-closed：此时 guard 装不上同样必须拒绝挂载。
  {
    const world = makeWorld(CLOSE_WEB_CONFIG, { faults: { guard: 'missing' } })
    const agent = world.createAgent('guard-agent-3', { sessionId: 'never-attached' })
    await assert.rejects(world.controller.applyTo(agent), /guard|fail-closed|会话策略/i)
    assert.equal(world.controller.activeCount, 0)
    assert.ok(world.warnings.length > 0)
  }

  // (d) 没有任何禁用限制（策略读取器存在但两个开关都为 false）：guard 缺失/抛错不改变普通分组。
  for (const guardFault of ['missing', 'throw']) {
    const world = makeWorld(CLOSE_WEB_CONFIG, { faults: { guard: guardFault } })
    world.setPolicy('ordinary-session', { disableOpenViking: false, disableWebTools: false })
    const agent = world.createAgent('ordinary-agent', { sessionId: 'ordinary-session' })
    const result = await world.controller.applyTo(agent)
    assert.equal(result, undefined, `${guardFault}: 无隐私限制时挂载不应抛错`)
    assert.equal(world.controller.activeCount, 1)
    assert.equal(world.guardCount(agent), 0)
    assert.deepEqual(world.warnings, [], `${guardFault}: 无隐私限制时不应有 guard 诊断`)
    assert.deepEqual(world.visible(agent), ordinaryWithoutWeb)
    assert.equal((await world.execute(agent, 'mcp__web_tools__fetch')).isError, true, 'close 分组仍然生效')
    assert.equal(world.bodyCalls('mcp__web_tools__fetch'), 0)
    assert.equal((await world.execute(agent, 'read')).isError, false)
  }

  // (e) 旧构造方式（完全不传策略读取器）且宿主没有 guard：原有分组行为不变。
  {
    const world = makeWorld(CLOSE_WEB_CONFIG, { policy: false, faults: { guard: 'missing' } })
    const agent = world.createAgent('legacy-guardless-agent')
    const result = await world.controller.applyTo(agent)
    assert.equal(result, undefined)
    assert.equal(world.controller.activeCount, 1)
    assert.equal(world.guardCount(agent), 0)
    assert.deepEqual(world.warnings, [])
    assert.deepEqual(world.visible(agent), ordinaryWithoutWeb)
    assert.equal((await world.execute(agent, 'mcp__web_tools__fetch')).isError, true)
  }

  // (f) 挂载时无限制所以容忍了 guard 安装失败；之后保存启用隐私开关时 syncAll 必须失败关闭，
  //     不能因为 guard 没装上就按默认允许；修复 guard 后同步恢复执行时校验。
  {
    const world = makeWorld(CLOSE_WEB_CONFIG, { faults: { guard: 'throw' } })
    world.setPolicy('lazy-session', { disableOpenViking: false, disableWebTools: false })
    const agent = world.createAgent('lazy-agent', { sessionId: 'lazy-session' })
    await world.controller.applyTo(agent)
    assert.equal(world.controller.activeCount, 1)
    assert.equal(world.guardCount(agent), 0)
    assert.deepEqual(world.warnings, [])

    world.setPolicy('lazy-session', { disableOpenViking: true, disableWebTools: false })
    assert.throws(() => world.controller.syncAll(), /guard|fail-closed|会话策略/i)
    assert.ok(world.warnings.length > 0, '同步时补装 guard 失败必须留下诊断')
    assert.equal(world.guardCount(agent), 0)
    // 即使 guard 缺失，可见性上的 deny 仍已施加（纵深防御）；工具不可见也不可调用。
    assert.equal(world.visible(agent).includes('mcp__openviking__search'), false)
    assert.equal((await world.execute(agent, 'mcp__openviking__search')).isError, true)
    assert.equal(world.bodyCalls('mcp__openviking__search'), 0)

    world.faults.guard = 'ok'
    world.warnings.length = 0
    world.controller.syncAll()
    assert.equal(world.guardCount(agent), 1, '修复后应补装 guard')
    assert.deepEqual(world.warnings, [])
    assert.deepEqual(world.visible(agent), ordinaryWithoutBothPrefixes)
    assert.equal((await world.execute(agent, 'mcp__openviking__search')).isError, true)
    assert.equal(world.bodyCalls('mcp__openviking__search'), 0)

    // 恢复允许后同步：限制解除，工具可见可调用。
    world.setPolicy('lazy-session', { disableOpenViking: false, disableWebTools: false })
    world.controller.syncAll()
    assert.equal(world.visible(agent).includes('mcp__openviking__search'), true)
    assert.equal((await world.execute(agent, 'mcp__openviking__search')).isError, false)
    assert.equal(world.bodyCalls('mcp__openviking__search'), 1)
    assert.deepEqual(world.visible(agent), ordinaryWithoutWeb)
  }
}

// ── 12. scope 安装失败：有隐私限制时 applyTo 拒绝；无限制/旧构造保持原分组行为 ──────────
{
  const CLOSE_WEB_CONFIG = [
    { id: 'web', tools_regex: '^mcp__web_tools__', description: '', status: 'close' },
  ]
  const ordinaryWithoutWeb = sorted(TOOL_NAMES.filter((name) => !name.startsWith('mcp__web_tools__')))
  const ordinaryWithoutBothPrefixes = sorted(
    TOOL_NAMES.filter(
      (name) => !name.startsWith('mcp__web_tools__') && !name.startsWith('mcp__openviking__'),
    ),
  )

  // (a) scope.plugin 同步抛错 + 禁用 Web Tools：拒绝挂载；修复后重试成功。
  {
    const world = makeWorld(CLOSE_WEB_CONFIG, { faults: { scopePlugin: 'throw' } })
    world.setPolicy('scope-throw', { disableOpenViking: false, disableWebTools: true })
    const agent = world.createAgent('scope-agent-1', { sessionId: 'scope-throw' })
    await assert.rejects(world.controller.applyTo(agent), /scope|fail-closed|会话策略|挂载/i)
    assert.equal(world.controller.activeCount, 0)
    assert.ok(world.warnings.length > 0)
    assert.equal(world.guardCount(agent), 0)
    assert.equal(world.registered(agent, 'web'), undefined)

    world.faults.scopePlugin = 'ok'
    world.warnings.length = 0
    await world.controller.applyTo(agent)
    assert.equal(world.controller.activeCount, 1)
    assert.equal(world.guardCount(agent), 1)
    assert.deepEqual(world.warnings, [])
    assert.deepEqual(world.visible(agent), ordinaryWithoutWeb)
    assert.equal((await world.execute(agent, 'mcp__web_tools__fetch')).isError, true)
    assert.equal(world.bodyCalls('mcp__web_tools__fetch'), 0)
  }

  // (b) scope.plugin 返回 rejected Promise + 禁用 OpenViking：applyTo 的 Promise 必须拒绝。
  {
    const world = makeWorld(CLOSE_WEB_CONFIG, { faults: { scopePlugin: 'reject' } })
    world.setPolicy('scope-reject', { disableOpenViking: true, disableWebTools: false })
    const agent = world.createAgent('scope-agent-2', { sessionId: 'scope-reject' })
    await assert.rejects(world.controller.applyTo(agent), /scope|fail-closed|会话策略|挂载/i)
    assert.equal(world.controller.activeCount, 0)
    assert.ok(world.warnings.length > 0)
    assert.equal(world.guardCount(agent), 0)

    world.faults.scopePlugin = 'ok'
    world.warnings.length = 0
    await world.controller.applyTo(agent)
    assert.equal(world.controller.activeCount, 1)
    assert.equal(world.guardCount(agent), 1)
    assert.deepEqual(world.warnings, [])
    assert.deepEqual(world.visible(agent), ordinaryWithoutBothPrefixes)
    assert.equal((await world.execute(agent, 'mcp__openviking__search')).isError, true)
    assert.equal(world.bodyCalls('mcp__openviking__search'), 0)
  }

  // (c) 缺少可用作用域 / scope.plugin 方法本身不可用：隐私限制生效时同样失败关闭。
  {
    const world = makeWorld(CLOSE_WEB_CONFIG)
    world.setPolicy('scope-broken', { disableOpenViking: false, disableWebTools: true })
    const noPlugin = world.createAgent('scope-agent-3', { sessionId: 'scope-broken' })
    noPlugin.ctx.plugin = undefined
    await assert.rejects(world.controller.applyTo(noPlugin), /scope|fail-closed|作用域|会话策略/i)
    assert.equal(world.controller.activeCount, 0)
    assert.ok(world.warnings.length > 0)

    const noCtx = world.createAgent('scope-agent-4', { sessionId: 'scope-broken' })
    noCtx.ctx = undefined
    await assert.rejects(world.controller.applyTo(noCtx), /scope|fail-closed|作用域|会话策略/i)
    assert.equal(world.controller.activeCount, 0)
  }

  // (d) scope.plugin 违反契约返回非 thenable：无法确认安装完成，隐私限制生效时必须拒绝。
  {
    const world = makeWorld(CLOSE_WEB_CONFIG, { faults: { scopePlugin: 'nonThenable' } })
    world.setPolicy('scope-invalid', { disableOpenViking: false, disableWebTools: true })
    const agent = world.createAgent('scope-agent-5', { sessionId: 'scope-invalid' })
    await assert.rejects(world.controller.applyTo(agent), /scope|fiber|fail-closed|会话策略|挂载/i)
    assert.equal(world.controller.activeCount, 0)
    assert.ok(world.warnings.length > 0)
    assert.equal(world.guardCount(agent), 0)

    world.faults.scopePlugin = 'ok'
    world.warnings.length = 0
    await world.controller.applyTo(agent)
    assert.equal(world.controller.activeCount, 1)
    assert.equal(world.guardCount(agent), 1)
    assert.deepEqual(world.visible(agent), ordinaryWithoutWeb)
  }

  // (e) 没有隐私限制（两个开关都 false）时 scope 安装失败保留旧行为：只记诊断，不抛错。
  for (const mode of ['throw', 'reject']) {
    const world = makeWorld(CLOSE_WEB_CONFIG, { faults: { scopePlugin: mode } })
    world.setPolicy('scope-ordinary', { disableOpenViking: false, disableWebTools: false })
    const agent = world.createAgent('scope-ordinary-agent', { sessionId: 'scope-ordinary' })
    const result = await world.controller.applyTo(agent)
    assert.equal(result, undefined, `${mode}: 无隐私限制时挂载失败不应向调用方抛错`)
    assert.equal(world.controller.activeCount, 0)
    assert.ok(world.warnings.some((line) => line.includes('挂载 agent')), `${mode}: 应保留原挂载失败诊断`)
  }

  // (f) 旧构造方式（不传策略读取器）：scope 安装同步抛错仍按旧行为只警告并返回 undefined。
  {
    const world = makeWorld(CLOSE_WEB_CONFIG, { policy: false, faults: { scopePlugin: 'throw' } })
    const agent = world.createAgent('scope-legacy-agent')
    const result = world.controller.applyTo(agent)
    assert.equal(result, undefined)
    assert.equal(world.controller.activeCount, 0)
    assert.ok(world.warnings.some((line) => line.includes('挂载 agent')))
    assert.deepEqual(world.visible(agent), sorted(TOOL_NAMES))
  }
}

// ── 13. assertProtected(agent)：Host 推理前的同步保护断言（限制 + guard + 挂载状态） ─────
{
  const CLOSE_WEB_CONFIG = [
    { id: 'web', tools_regex: '^mcp__web_tools__', description: '', status: 'close' },
  ]

  // (a) 从未挂载、guard 安装失败导致挂载被拒绝、scope 安装失败：活跃隐私策略一律断言失败。
  {
    const world = makeWorld(CLOSE_WEB_CONFIG)
    world.setPolicy('assert-active', { disableOpenViking: true, disableWebTools: false })
    const neverMounted = world.createAgent('assert-agent-1', { sessionId: 'assert-active' })
    assert.throws(
      () => world.controller.assertProtected(neverMounted),
      /fail-closed|未挂载|保护/i,
      '未挂载的 agent 在需要隐私保护时不能通过断言',
    )
  }
  {
    const world = makeWorld(CLOSE_WEB_CONFIG, { faults: { guard: 'missing' } })
    world.setPolicy('assert-guard', { disableOpenViking: true, disableWebTools: false })
    const agent = world.createAgent('assert-agent-2', { sessionId: 'assert-guard' })
    await assert.rejects(world.controller.applyTo(agent))
    assert.throws(
      () => world.controller.assertProtected(agent),
      /fail-closed|未挂载|保护/i,
      'guard 安装失败的 agent 即使之前 applyTo 失败也必须被断言拦截',
    )
  }
  {
    const world = makeWorld(CLOSE_WEB_CONFIG, { faults: { scopePlugin: 'reject' } })
    world.setPolicy('assert-scope', { disableOpenViking: true, disableWebTools: false })
    const agent = world.createAgent('assert-agent-3', { sessionId: 'assert-scope' })
    await assert.rejects(world.controller.applyTo(agent))
    assert.throws(
      () => world.controller.assertProtected(agent),
      /fail-closed|未挂载|保护/i,
      'scope 挂载失败的 agent 必须被断言拦截',
    )
  }

  // (b) 正常挂载并同步后通过；策略变化但未 syncAll 时必须拒绝；同步后恢复通过。
  {
    const world = makeWorld(CLOSE_WEB_CONFIG)
    world.setPolicy('assert-ok', { disableOpenViking: true, disableWebTools: false })
    const agent = world.createAgent('assert-agent-4', { sessionId: 'assert-ok' })
    await world.controller.applyTo(agent)
    assert.equal(world.controller.assertProtected(agent), true)
    assert.equal(world.visible(agent).includes('mcp__openviking__search'), false)

    world.setPolicy('assert-ok', { disableOpenViking: true, disableWebTools: true })
    assert.throws(
      () => world.controller.assertProtected(agent),
      /fail-closed|同步|变化|保护/i,
      '策略新增禁用项但尚未同步时必须断言失败',
    )
    world.controller.syncAll()
    assert.equal(world.controller.assertProtected(agent), true)
    assert.equal(world.visible(agent).includes('mcp__web_tools__fetch'), false)

    // 两个开关都关闭 = 无隐私限制：不需要隐私 guard/限制，普通分组会话可正常推理。
    world.setPolicy('assert-ok', { disableOpenViking: false, disableWebTools: false })
    assert.equal(world.controller.assertProtected(agent), true)
    world.controller.syncAll()
    assert.equal(world.controller.assertProtected(agent), true)
    assert.ok(world.visible(agent).includes('mcp__openviking__search'))
    assert.equal(world.visible(agent).includes('mcp__web_tools__fetch'), false, 'close 分组仍然隐藏 web 工具')
  }

  // (c) 挂载时无隐私限制、guard 安装失败被容忍：无隐私时通过；启用后未同步/同步失败仍拒绝；
  //     补装 guard 并同步成功后通过。
  {
    const world = makeWorld(CLOSE_WEB_CONFIG, { faults: { guard: 'throw' } })
    world.setPolicy('assert-lazy', { disableOpenViking: false, disableWebTools: false })
    const agent = world.createAgent('assert-agent-5', { sessionId: 'assert-lazy' })
    await world.controller.applyTo(agent)
    assert.equal(world.controller.assertProtected(agent), true)

    world.setPolicy('assert-lazy', { disableOpenViking: false, disableWebTools: true })
    assert.throws(
      () => world.controller.assertProtected(agent),
      /fail-closed|guard|同步|保护/i,
      '策略启用后尚未 sync 且 guard 未安装，断言必须失败',
    )
    assert.throws(() => world.controller.syncAll(), /guard|fail-closed|保护/i)
    assert.throws(
      () => world.controller.assertProtected(agent),
      /fail-closed|guard|同步|保护/i,
      '补装 guard 失败的 sync 之后断言仍必须失败',
    )
    assert.equal(world.visible(agent).includes('mcp__web_tools__fetch'), false)

    world.faults.guard = 'ok'
    world.controller.syncAll()
    assert.equal(world.controller.assertProtected(agent), true)
    assert.equal(world.visible(agent).includes('mcp__web_tools__fetch'), false)
    world.setPolicy('assert-lazy', { disableOpenViking: false, disableWebTools: false })
    world.controller.syncAll()
    assert.equal(world.controller.assertProtected(agent), true)
  }

  // (d) 没有隐私限制（两个开关都 false / 旧构造方式）时，普通分组即使挂载失败/缺 guard 也不阻断推理。
  {
    const world = makeWorld(CLOSE_WEB_CONFIG, { faults: { guard: 'missing' } })
    world.setPolicy('assert-off', { disableOpenViking: false, disableWebTools: false })
    const agent = world.createAgent('assert-agent-6', { sessionId: 'assert-off' })
    await world.controller.applyTo(agent)
    assert.equal(world.controller.assertProtected(agent), true)

    const failedScopeWorld = makeWorld(CLOSE_WEB_CONFIG, {
      faults: { guard: 'missing', scopePlugin: 'throw' },
    })
    failedScopeWorld.setPolicy('assert-off-2', { disableOpenViking: false, disableWebTools: false })
    const failedAgent = failedScopeWorld.createAgent('assert-agent-7', { sessionId: 'assert-off-2' })
    await failedScopeWorld.controller.applyTo(failedAgent)
    assert.equal(failedScopeWorld.controller.assertProtected(failedAgent), true)

    const legacyWorld = makeWorld(CLOSE_WEB_CONFIG, { policy: false, faults: { guard: 'missing' } })
    const legacyAgent = legacyWorld.createAgent('assert-agent-8')
    await legacyWorld.controller.applyTo(legacyAgent)
    assert.equal(legacyWorld.controller.assertProtected(legacyAgent), true)
  }

  // (e) 控制器卸载后，活跃隐私策略的会话不再有保护，断言必须失败。
  {
    const world = makeWorld(CLOSE_WEB_CONFIG)
    world.setPolicy('assert-dispose', { disableOpenViking: true, disableWebTools: false })
    const agent = world.createAgent('assert-agent-9', { sessionId: 'assert-dispose' })
    await world.controller.applyTo(agent)
    assert.equal(world.controller.assertProtected(agent), true)
    world.controller.dispose()
    assert.throws(
      () => world.controller.assertProtected(agent),
      /fail-closed|未挂载|保护/i,
      '卸载后不能继续报告受保护',
    )
  }

  // (f) 策略读取失败（未知会话）按全部禁用；guard 安装成功且 deny 已同步 => 保护已 fail-closed 生效。
  {
    const world = makeWorld(CLOSE_WEB_CONFIG)
    const agent = world.createAgent('assert-agent-10', { sessionId: 'missing-assert' })
    await world.controller.applyTo(agent)
    assert.equal(world.controller.assertProtected(agent), true)
    assert.equal(world.visible(agent).includes('mcp__openviking__search'), false)
    assert.equal(world.visible(agent).includes('mcp__web_tools__fetch'), false)
    assert.ok(world.warnings.length > 0)
  }
}

console.log('lib/tool-groups.js: session policy restriction assertions passed')
