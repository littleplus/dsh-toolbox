// OpenViking 记忆适配器测试，分两层：
//   1) 默认：注入最小假官方模块的确定性门控测试，不依赖可选官方包、Node 22 或网络。
//   2) opt-in：用真实官方 @openviking/dsh-memory-plugin@1.0.6 的 apply + flow，
//      仅把网络层替换成记录请求的假服务。纯 Node 测试进程没有 DSH 运行时的
//      @deepseek-ai 模块解析，因此用 module.registerHooks 只为本测试进程提供三个
//      peer 的最小替身；不修改安装目录、配置或用户状态目录。
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const { mountMemory, checkPendingQueueEnv } = await import('../lib/memory.js')

// 官方真实流程测试为 opt-in：默认 npm test 不依赖桌面安装的可选 peer 包，
// 也不要求 Node 22 的 module.registerHooks。默认只跑下方注入假官方的确定性门控测试。
// 本机完整运行：DSH_TOOLBOX_TEST_OPENVIKING=1 npm run test:memory（活跃 profile 来自 DSH_PROFILE_DIR/profileContext）
// 或 DSH_TOOLBOX_OPENVIKING_PLUGIN=<官方 1.0.6 fixture 目录或入口>。
const OFFICIAL_ENABLED = process.env.DSH_TOOLBOX_TEST_OPENVIKING === '1'
  || Boolean(process.env.DSH_TOOLBOX_OPENVIKING_PLUGIN?.trim())

// ═══════════════════════════════════════════════════════════════════════════
// 默认确定性门控测试：注入最小假官方模块，不依赖 @openviking/dsh-memory-plugin，
// 不需要 Node 22 registerHooks，也不访问网络或用户目录。
// ═══════════════════════════════════════════════════════════════════════════
const FAKE_PROFILE = 'FAKE-PROFILE-BLOCK'
const FAKE_RECALL = 'FAKE-RECALL-BLOCK'

function makeFakeOfficial() {
  const record = {
    applied: false,
    options: null,
    calls: [],
    preStepCalls: [],
    ends: [],
    closed: 0,
    createdGate: null,
    skillCandidate: { name: 'fake-openviking-skill-filesystem' },
    skillConfig: { providerName: 'openviking', includeDefaultRoots: false, bundledSkillDir: 'C:/fake/openviking/skills' },
    mcpConfig: { transport: 'stdio', serverName: 'openviking' },
  }
  const module = {
    name: 'openviking-memory',
    inject: ['agents', 'sessions', 'tools'],
    apply(ctx, options) {
      record.applied = true
      record.options = options
      ctx.on('agent/created', async ({ agent, source, signal }) => {
        record.calls.push(`agent/created:${agent.session.id}:${agent.status}:${source}`)
        if (!agent.ctx?.effect) throw new Error('fake official 需要 agent.ctx.effect')
        agent.ctx.effect(() => () => { record.ends.push(agent.session.id) }, 'fake-official-end-session')
        const gate = record.createdGate
        if (gate) await gate
        await Promise.resolve()
        const message = {
          role: 'user',
          content: [{ type: 'text', text: FAKE_PROFILE }],
          source: { kind: 'plugin:openviking-memory', plugin: 'openviking-memory', form: 'instructions' },
        }
        if (!signal?.aborted && agent.status === 'idle') agent.inject(message)
        return undefined
      })
      // 与官方一致：prepend，先 await next()，且无条件读取 signal.aborted。
      ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
        record.preStepCalls.push({ id: agent.session.id, signal })
        const aborted = signal.aborted
        const decision = await next()
        record.calls.push(`pre-step:${agent.session.id}:${decision.messages.length}:${aborted}`)
        if (aborted || decision.kind !== 'enter') return decision
        if (!decision.messages.some(message => message.role === 'user' && (message.source?.kind ?? 'user') === 'user')) return decision
        return {
          ...decision,
          messages: [...decision.messages, {
            role: 'user',
            content: [{ type: 'text', text: FAKE_RECALL }],
            source: { kind: 'plugin:openviking-memory', plugin: 'openviking-memory', form: 'recall' },
          }],
        }
      }, { prepend: true })
      ctx.on('session/event', (session, event) => {
        record.calls.push(`session/event:${session.id}:${event?.type}`)
      })
      ctx.on('session/flush', async session => {
        record.calls.push(`session/flush:${session.id}`)
      })
      ctx.on('tools/pre-execute', async (exec, next) => {
        record.calls.push(`tools/pre-execute:${exec.agent?.session?.id}`)
        return { kind: 'allow', from: 'fake-official-pre' }
      })
      ctx.on('tools/post-execute', async (exec, result, next) => {
        record.calls.push(`tools/post-execute:${exec.agent?.session?.id}`)
        return { from: 'fake-official-post' }
      })
      ctx.on('tools/execute', async (exec, next) => {
        record.calls.push(`tools/execute:${exec.agent?.session?.id}`)
        return { from: 'fake-official-execute' }
      })
      ctx.effect(() => async () => {
        record.closed += 1
        record.calls.push('official:adapter-dispose')
      }, 'fake-official-cleanup')
      ctx.plugin(record.skillCandidate, { ...record.skillConfig })
      ctx.plugin({ name: 'fake-mcp-client' }, { ...record.mcpConfig })
    },
  }
  return { record, version: '1.0.6', module }
}

class UnitPolicies {
  #records = new Map()
  #saved = new Map()
  #lockCalls = 0

  get lockCalls() { return this.#lockCalls }

  seedSaved(id, flags) { this.#saved.set(id, { ...flags }) }

  attach(agent, source) {
    const id = agent.session.id
    if (this.#records.has(id)) return
    const saved = this.#saved.get(id)
    if (saved) this.#records.set(id, { ...saved })
    else if (source === 'resume') this.#records.set(id, { locked: true, disableOpenViking: false, disableWebTools: false })
    else this.#records.set(id, { locked: false, disableOpenViking: false, disableWebTools: false })
  }

  get(id) {
    const record = this.#record(id)
    return { ...record }
  }

  set(id, flags) {
    const record = this.#record(id)
    if (record.locked) throw new Error('locked')
    Object.assign(record, flags)
  }

  lock(id) {
    this.#lockCalls += 1
    this.#record(id).locked = true
  }
  detach(id) { this.#records.delete(id) }

  #record(id) {
    const record = this.#records.get(id)
    if (!record) throw new Error(`unknown session ${id}`)
    return record
  }
}

function createUnitHarness() {
  const policies = new UnitPolicies()
  const bus = new Map()
  let order = 0
  const liveAgents = []
  const hostFibers = []
  const globalPluginCalls = []
  const skillsMounts = []
  const toolsSpy = { getCalls: [], get(name) { this.getCalls.push(name); return undefined } }
  const logger = {
    warnings: [],
    warn(message) { this.warnings.push(String(message)) },
    debug() {},
    info() {},
    error(message) { this.warnings.push(String(message)) },
  }
  const agentsService = { list: () => liveAgents.filter(agent => !agent.disposed) }
  const sessionsSpy = { get() { return undefined } }

  function createScope() {
    return { listeners: new Set(), effects: [], children: new Set(), disposed: false }
  }
  function removeListener(entry) {
    const list = bus.get(entry.event)
    const index = list ? list.indexOf(entry) : -1
    if (index >= 0) list.splice(index, 1)
  }
  function addListener(scope, event, fn, opts) {
    const entry = { event, fn, prepend: Boolean(opts?.prepend), order: order++, scope }
    const list = bus.get(event) ?? []
    list.push(entry)
    bus.set(event, list)
    scope.listeners.add(entry)
    return () => { removeListener(entry); scope.listeners.delete(entry) }
  }
  function addEffect(scope, fn, label) {
    const cleanup = fn()
    const entry = { cleanup, label }
    scope.effects.push(entry)
    return () => {
      const index = scope.effects.indexOf(entry)
      if (index >= 0) scope.effects.splice(index, 1)
      return cleanup?.()
    }
  }
  async function disposeScope(scope) {
    if (scope.disposed) return
    scope.disposed = true
    for (const entry of [...scope.listeners]) { removeListener(entry); scope.listeners.delete(entry) }
    for (const entry of [...scope.effects].reverse()) {
      try { await entry.cleanup?.() } catch (error) { logger.warn(`effect ${entry.label}: ${error}`) }
    }
    scope.effects = []
    for (const child of [...scope.children]) {
      if (typeof child.dispose === 'function') await child.dispose()
      else await disposeScope(child)
    }
    scope.children.clear()
  }
  function makeFiber(scope, run) {
    let disposing = null
    let ready
    const fiber = {
      dispose() {
        if (disposing) return disposing
        disposing = disposeScope(scope)
        return disposing
      },
      then(onFulfilled, onRejected) { return ready.then(onFulfilled, onRejected) },
    }
    ready = Promise.resolve().then(run)
    ready.catch(() => {})
    return fiber
  }
  function makeCtx(scope) {
    return {
      get(key) {
        if (key === 'agents') return agentsService
        if (key === 'tools') return toolsSpy
        if (key === 'sessions') return sessionsSpy
        if (key === 'logger') return logger
        return undefined
      },
      on(event, fn, opts) { return addListener(scope, event, fn, opts) },
      effect(fn, label) { return addEffect(scope, fn, label) },
      plugin(candidate, config) {
        globalPluginCalls.push({ candidate, config })
        const childScope = createScope()
        scope.children.add(childScope)
        const fiber = makeFiber(childScope, () => (
          typeof candidate === 'function' ? candidate(makeCtx(childScope), config) : candidate.apply(makeCtx(childScope), config)
        ))
        hostFibers.push(fiber)
        return fiber
      },
      get agents() { return agentsService },
      get tools() { return toolsSpy },
      get sessions() { return sessionsSpy },
      get logger() { return logger },
    }
  }

  const hostScope = createScope()
  const ctx = makeCtx(hostScope)
  // Host 与正式实现同一注册顺序/锁定语义。
  ctx.on('agent/created', async ({ agent, source }) => { policies.attach(agent, source) })
  ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
    const decision = await next()
    // 与当前 Host 一致：只在 awaited pre-step 中锁定任何非空进入决策。
    if (!signal?.aborted && decision.kind === 'enter' && decision.messages.length > 0) policies.lock(agent.session.id)
    return decision
  })
  ctx.on('agent/disposed', ({ agent }) => {
    if (typeof agent?.session?.id === 'string') policies.detach(agent.session.id)
  })

  function sorted(event, waterfallMode = false) {
    const list = [...(bus.get(event) ?? [])]
    if (waterfallMode) return list.sort((a, b) => (Number(b.prepend) - Number(a.prepend)) || (a.order - b.order))
    return list.sort((a, b) => a.order - b.order)
  }
  async function emitSerial(event, payload) {
    for (const entry of sorted(event)) {
      const result = await entry.fn(payload)
      if (result !== undefined) break
    }
  }
  function emitSync(event, ...args) {
    for (const entry of sorted(event)) entry.fn(...args)
  }
  async function waterfall(event, payload, base) {
    const entries = sorted(event, true)
    const dispatch = index => {
      if (index >= entries.length) return Promise.resolve(base())
      return Promise.resolve(entries[index].fn(payload, () => dispatch(index + 1)))
    }
    return dispatch(0)
  }
  async function waterfallArgs(event, args, base) {
    const entries = sorted(event, true)
    const dispatch = index => {
      if (index >= entries.length) return Promise.resolve(base())
      return Promise.resolve(entries[index].fn(...args, () => dispatch(index + 1)))
    }
    return dispatch(0)
  }
  async function flush(session) {
    for (const entry of sorted('session/flush')) await entry.fn(session)
  }
  function emitSessionEvent(agent, event) {
    const withTime = { time: Date.now(), ...event }
    agent.sessionEvents.push(withTime)
    emitSync('session/event', agent.session, withTime)
  }
  function textOf(message) {
    if (typeof message?.content === 'string') return message.content
    return (message?.content ?? []).map(block => block?.text ?? '').join('')
  }
  function userMessage(text) {
    return { role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }
  }
  function assistantMessage(text) {
    return { role: 'assistant', content: [{ type: 'text', text }] }
  }

  async function createAgent({ id, source = 'startup', status = 'idle', header = {} }) {
    const sessionEvents = []
    const session = { id, header: { cwd: 'C:/fake-workspace', ...header }, snapshotEvents: () => sessionEvents }
    const agent = {
      id, status, session, sessionEvents, injected: [], disposed: false,
      inject(message) { this.injected.push(message) },
    }
    agent.scope = createScope()
    agent.ctx = {
      get(key) { return key === 'logger' ? logger : undefined },
      on(event, fn, opts) { return addListener(agent.scope, event, fn, opts) },
      effect(fn, label) { return addEffect(agent.scope, fn, label) },
      plugin(candidate, config) {
        const mount = { candidate, config, agent, disposed: false }
        skillsMounts.push(mount)
        let mountDisposed = false
        const fiber = {
          dispose() {
            if (mountDisposed) return Promise.resolve()
            mountDisposed = true
            mount.disposed = true
            return Promise.resolve()
          },
          then(onFulfilled, onRejected) { return Promise.resolve().then(onFulfilled, onRejected) },
        }
        agent.scope.children.add({ dispose: fiber.dispose })
        return fiber
      },
      get logger() { return logger },
    }
    liveAgents.push(agent)
    await emitSerial('agent/created', { agent, source, signal: new AbortController().signal })
    return agent
  }

  async function preStep(agent, { text, turn = 1, signal = undefined, claimed = null } = {}) {
    const messages = claimed ? [...claimed] : [...agent.injected.splice(0)]
    const user = text === undefined ? null : userMessage(text)
    if (user) messages.push(user)
    const actualSignal = signal ?? new AbortController().signal
    // 与真实 rc.3 一致：payload 不携带 messages，但必须携带 signal。
    const decision = await waterfall('agent/pre-step', { agent, turn, step: 1, signal: actualSignal }, () => ({ kind: 'enter', messages }))
    return { decision, signal: actualSignal }
  }

  async function simulateTurn(agent, text, { turn = 1, signal = undefined } = {}) {
    emitSync('session/event', agent.session, { type: 'turn/start', data: { turn }, time: Date.now() })
    const { decision } = await preStep(agent, { text, turn, signal })
    for (const message of decision.messages ?? []) {
      if (message?.role === 'user') emitSessionEvent(agent, { type: 'user/message', data: message })
    }
    emitSessionEvent(agent, { type: 'assistant/message', data: { message: assistantMessage(`reply-to-${text}`) } })
    await flush(agent.session)
    return decision
  }

  async function disposeAgent(agent) {
    if (agent.disposed) return
    agent.disposed = true
    const index = liveAgents.indexOf(agent)
    if (index >= 0) liveAgents.splice(index, 1)
    await disposeScope(agent.scope)
    emitSync('agent/disposed', { agent })
  }

  async function mount(options = {}, deps) {
    const before = hostFibers.length
    await mountMemory(ctx, options, policies, deps)
    return { fiber: hostFibers[before] }
  }

  return {
    policies, logger, toolsSpy, skillsMounts, globalPluginCalls,
    mount, createAgent, preStep, simulateTurn, emitSessionEvent, disposeAgent, flush,
    textOf, userMessage, assistantMessage, waterfallArgs, emitSync,
    async disposeAdapter(fiber) { await fiber.dispose() },
  }
}

// U1. 注入假官方（无可选包）：选项浅拷贝透传、不修改；空白零处理；首轮画像+召回各一次；
//     二轮不重新初始化；skills 只挂 enabled agent；MCP 全局转发；卸载释放作用域技能。
{
  const h = createUnitHarness()
  const official = makeFakeOfficial()
  const options = { marker: 'alpha', nested: { level: 1 }, mcpEnabled: false }
  const mounted = await h.mount(options, { official })
  assert.equal(official.record.applied, true)
  assert.notEqual(official.record.options, options, '传给官方的 options 应是隔离副本')
  assert.equal(official.record.options.mcpEnabled, false)
  assert.equal(official.record.options.nested, options.nested)
  assert.deepEqual(options, { marker: 'alpha', nested: { level: 1 }, mcpEnabled: false })

  const agent = await h.createAgent({ id: 'u-normal' })
  assert.deepEqual(official.record.calls, [], '空白新会话不得进入任何官方监听器')
  assert.equal(h.skillsMounts.length, 0)
  assert.deepEqual(h.globalPluginCalls.filter(call => call.config).map(call => call.config.serverName), ['openviking'])

  const first = await h.simulateTurn(agent, 'first unit prompt')
  const texts = first.messages.map(h.textOf)
  assert.equal(texts.filter(text => text.includes(FAKE_PROFILE)).length, 1)
  assert.equal(texts.filter(text => text.includes(FAKE_RECALL)).length, 1)
  assert.ok(texts.findIndex(text => text.includes(FAKE_PROFILE)) < texts.findIndex(text => text.includes(FAKE_RECALL)))
  assert.equal(official.record.calls.filter(call => call.startsWith('agent/created:u-normal')).length, 1)
  assert.equal(h.policies.lockCalls, 1, '适配器不得自行调用 policies.lock（仅 Host 的 awaited pre-step 一次）')
  assert.equal(h.skillsMounts.length, 1)
  assert.equal(h.skillsMounts[0].agent, agent)
  assert.equal(h.skillsMounts[0].candidate, official.record.skillCandidate)
  assert.equal(h.skillsMounts[0].config.providerName, 'openviking')
  assert.equal(h.skillsMounts[0].config.includeDefaultRoots, false)
  assert.equal(h.globalPluginCalls.some(call => call.config?.providerName === 'openviking'), false, 'skills 不得全局挂载')
  // 事件顺序（当前 Host）：turn/start 时仍未锁定，不调用官方；awaited pre-step 由 Host 锁定后才延迟
  // 执行 agent/created → 官方 pre-step 召回 → pre-step 返回最终 decision 后宿主才追加 user/message 事件。
  const ordered = official.record.calls
  const indexCreated = ordered.findIndex(call => call.startsWith('agent/created:u-normal'))
  const indexPreStep = ordered.findIndex(call => call.startsWith('pre-step:u-normal'))
  const indexFirstUser = ordered.indexOf('session/event:u-normal:user/message')
  assert.equal(ordered.indexOf('session/event:u-normal:turn/start'), -1, 'turn/start 尚未锁定策略，不得调用官方监听器')
  assert.ok(indexCreated < indexPreStep, '官方 created 初始化应先于官方 pre-step 召回')
  assert.ok(indexPreStep < indexFirstUser, '会话 user/message 事件在 pre-step decision 之后才追加')
  assert.ok(official.record.calls.includes('session/event:u-normal:user/message'))
  assert.ok(official.record.calls.includes('session/event:u-normal:assistant/message'))
  assert.ok(official.record.calls.includes('session/flush:u-normal'))

  const second = await h.simulateTurn(agent, 'second unit prompt', { turn: 2 })
  assert.equal(second.messages.some(message => h.textOf(message).includes(FAKE_PROFILE)), false, '第二轮不得重复注入画像')
  assert.equal(second.messages.filter(message => h.textOf(message).includes(FAKE_RECALL)).length, 1)
  assert.equal(official.record.calls.filter(call => call.startsWith('agent/created:u-normal')).length, 1, '初始化只一次')
  assert.equal(h.skillsMounts.length, 1, 'skill provider 只挂一次')
  assert.deepEqual(h.logger.warnings, [])

  await h.disposeAgent(agent)
  assert.deepEqual(official.record.ends, ['u-normal'], '销毁会话应释放官方 agent 作用域 effect')
  await h.disposeAdapter(mounted.fiber)
  assert.equal(official.record.closed, 1)
  assert.equal(h.skillsMounts[0].disposed, true, 'adapter 卸载应释放它挂在 agent 上的 skill fiber')
}

// U2. 禁用记忆（仅禁记忆）：官方每个监听器零调用，pre-step 原样返回；无 skills/pending/注入。
{
  const h = createUnitHarness()
  const official = makeFakeOfficial()
  await h.mount({}, { official })
  const agent = await h.createAgent({ id: 'u-disabled' })
  h.policies.set('u-disabled', { disableOpenViking: true, disableWebTools: false })
  const decision = await h.simulateTurn(agent, 'top secret disabled prompt')
  assert.deepEqual(decision.messages.map(h.textOf), ['top secret disabled prompt'])
  assert.deepEqual(agent.injected, [])

  h.emitSessionEvent(agent, { type: 'user/message', data: h.userMessage('extra raw event') })
  h.emitSessionEvent(agent, { type: 'tool/call', data: { callId: 'c1', name: 'mcp__openviking__search' } })
  h.emitSessionEvent(agent, { type: 'tool/result', data: { message: { role: 'tool', content: [] } } })
  h.emitSessionEvent(agent, { type: 'compaction/start', data: {} })
  h.emitSessionEvent(agent, { type: 'assistant/message', data: { message: h.assistantMessage('secret reply') } })
  await h.flush(agent.session)

  let nextCalls = 0
  const exec = { name: 'bash', arguments: { command: 'cat viking://~/x' }, agent }
  const pre = await h.waterfallArgs('tools/pre-execute', [exec], async () => { nextCalls++; return { kind: 'allow', from: 'base' } })
  assert.deepEqual(pre, { kind: 'allow', from: 'base' })
  const post = await h.waterfallArgs('tools/post-execute', [exec, {}], async () => { nextCalls++; return { from: 'base-post' } })
  assert.deepEqual(post, { from: 'base-post' })
  const run = await h.waterfallArgs('tools/execute', [exec], async () => { nextCalls++; return { from: 'base-execute' } })
  assert.deepEqual(run, { from: 'base-execute' })
  assert.equal(nextCalls, 3, '禁用会话的三个工具钩子都应直接透传 next')
  assert.deepEqual(h.toolsSpy.getCalls, [])

  await h.disposeAgent(agent)
  assert.deepEqual(official.record.calls, [], '禁用会话对官方监听器为零调用')
  assert.deepEqual(official.record.ends, [])
  assert.deepEqual(h.skillsMounts, [], '禁用会话不得挂载 OpenViking skills')
  assert.deepEqual(official.record.preStepCalls, [])
}

// U3. 严格允许：只有 disableOpenViking === false 才运行官方；缺失/null 一律不运行。
for (const [id, flags] of [
  ['u-missing', { locked: true, disableWebTools: false }],
  ['u-null', { locked: true, disableOpenViking: null, disableWebTools: false }],
  ['u-truthy-string', { locked: true, disableOpenViking: 'false', disableWebTools: false }],
]) {
  const h = createUnitHarness()
  const official = makeFakeOfficial()
  h.policies.seedSaved(id, flags)
  await h.mount({}, { official })
  const agent = await h.createAgent({ id, source: 'resume' })
  assert.deepEqual(agent.injected, [])
  const decision = await h.simulateTurn(agent, 'strict allow check')
  assert.deepEqual(decision.messages.map(h.textOf), ['strict allow check'])
  h.emitSessionEvent(agent, { type: 'compaction/start', data: {} })
  await h.flush(agent.session)
  await h.disposeAgent(agent)
  assert.deepEqual(official.record.calls, [], `${id}: 非 false 的 disableOpenViking 不得运行官方`)
  assert.deepEqual(h.skillsMounts, [])
}

// U4. 策略逐事件同步读取；未知策略 fail-closed；不依赖 payload.messages。
{
  const h = createUnitHarness()
  const official = makeFakeOfficial()
  await h.mount({}, { official })
  const agent = await h.createAgent({ id: 'u-unknown' })
  h.policies.get = () => { throw new Error('unknown session') }
  const decision = await h.simulateTurn(agent, 'unknown policy')
  assert.deepEqual(decision.messages.map(h.textOf), ['unknown policy'])
  assert.deepEqual(official.record.calls, [])
  assert.deepEqual(h.skillsMounts, [])
}

// U5. 信号：host 的首个 pre-step signal 原样转发给官方 pre-step；首个 pre-step 中途被中止时
//     官方已捕获的画像暂存到下一轮（即使下一轮已并发等待初始化），既不丢失也不重复。
{
  const h = createUnitHarness()
  const official = makeFakeOfficial()
  await h.mount({}, { official })
  const agent = await h.createAgent({ id: 'u-abort' })
  h.policies.set('u-abort', { disableOpenViking: false, disableWebTools: false })
  let releaseGate
  official.record.createdGate = new Promise(resolve => { releaseGate = resolve })
  const abortController = new AbortController()
  h.emitSync('session/event', agent.session, { type: 'turn/start', data: { turn: 1 }, time: Date.now() })
  const pending = h.preStep(agent, { text: 'aborted first prompt', signal: abortController.signal })
  // 等微任务推进到假官方 created 的 gate（说明初始化已启动）。
  for (let i = 0; i < 20 && !official.record.calls.some(call => call.startsWith('agent/created:u-abort')); i++) {
    await new Promise(resolve => setTimeout(resolve, 0))
  }
  assert.ok(official.record.calls.some(call => call.startsWith('agent/created:u-abort')), '初始化应已启动')
  // 下一轮在初始化尚未完成时就并发进入 pre-step，等同一个初始化 Promise。
  const nextController = new AbortController()
  const pendingNext = h.preStep(agent, { text: 'next after abort', turn: 2, signal: nextController.signal })
  await new Promise(resolve => setTimeout(resolve, 0))
  abortController.abort()
  official.record.createdGate = null
  releaseGate()
  const [aborted, secondRun] = await Promise.all([pending, pendingNext])
  assert.deepEqual(aborted.decision.messages.map(h.textOf), ['aborted first prompt'], '中止轮只看到原决策')
  assert.equal(official.record.preStepCalls.some(call => call.signal === abortController.signal), false, '中止轮不得调用官方 pre-step')
  assert.equal(aborted.decision.messages.some(message => h.textOf(message).includes(FAKE_PROFILE)), false)
  // 下一轮新 signal：暂存画像本轮交付一次，官方 pre-step 收到的是这一轮原样的 signal。
  const texts = secondRun.decision.messages.map(h.textOf)
  assert.equal(texts.filter(text => text.includes(FAKE_PROFILE)).length, 1)
  assert.equal(texts.filter(text => text.includes(FAKE_RECALL)).length, 1)
  assert.ok(texts.some(text => text.includes('next after abort')))
  assert.equal(official.record.calls.filter(call => call.startsWith('agent/created:u-abort')).length, 1, '中止后不重新初始化')
  assert.equal(official.record.preStepCalls.length, 1)
  assert.equal(official.record.preStepCalls[0].signal, nextController.signal, 'host signal 应原样转发')
  // 模拟该轮随后 append 事件并 flush。
  for (const message of secondRun.decision.messages) {
    if (message.role === 'user') h.emitSessionEvent(agent, { type: 'user/message', data: message })
  }
  h.emitSessionEvent(agent, { type: 'assistant/message', data: { message: h.assistantMessage('reply after abort') } })
  await h.flush(agent.session)
  await h.disposeAgent(agent)
}

// U6. 热重载恢复：新 adapter 对已有官方消息的 enabled 现存会话走非 idle 恢复且不重复注入；
//     现存 disabled 会话完全跳过。
{
  const h = createUnitHarness()
  const official = makeFakeOfficial()
  h.policies.seedSaved('u-adopt', { locked: true, disableOpenViking: false, disableWebTools: false })
  const live = await h.createAgent({ id: 'u-adopt', source: 'resume' })
  live.sessionEvents.push({
    type: 'user/message',
    data: { role: 'user', content: [{ type: 'text', text: 'old profile' }], source: { kind: 'plugin:openviking-memory', plugin: 'openviking-memory', form: 'instructions' } },
  })
  h.policies.seedSaved('u-existing-disabled', { locked: true, disableOpenViking: true, disableWebTools: false })
  const off = await h.createAgent({ id: 'u-existing-disabled', source: 'resume' })
  const mounted = await h.mount({}, { official })
  for (let i = 0; i < 20 && !official.record.calls.some(call => call.startsWith('agent/created:u-adopt')); i++) {
    await new Promise(resolve => setTimeout(resolve, 0))
  }
  assert.ok(official.record.calls.includes('agent/created:u-adopt:running:resume'))
  assert.equal(live.injected.length, 0, '恢复不得重新向会话注入画像')
  assert.equal(h.skillsMounts.filter(mount => mount.agent === live).length, 1)
  assert.equal(h.skillsMounts.filter(mount => mount.agent === off).length, 0)
  assert.equal(official.record.calls.some(call => call.includes('u-existing-disabled')), false)

  const decision = await h.simulateTurn(live, 'after adoption', { turn: 2 })
  assert.equal(decision.messages.some(message => h.textOf(message).includes(FAKE_PROFILE)), false)
  assert.equal(decision.messages.filter(message => h.textOf(message).includes(FAKE_RECALL)).length, 1)
  await h.disposeAgent(live)
  await h.disposeAgent(off)
  await h.disposeAdapter(mounted.fiber)
  assert.deepEqual(official.record.ends, ['u-adopt'])
}

// U7. 包身份校验：显式 fixture 目录必须同时匹配官方包名和 1.0.6 版本，否则拒绝接管。
{
  const makeFixture = (name, version) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'dsh-toolbox-mem-fixture-'))
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, version, type: 'module', main: 'index.mjs' }))
    writeFileSync(path.join(dir, 'index.mjs'), 'export function apply() {}\n')
    return dir
  }
  const wrongVersion = makeFixture('@openviking/dsh-memory-plugin', '9.9.9')
  const wrongName = makeFixture('@acme/openviking-clone', '1.0.6')
  try {
    const h1 = createUnitHarness()
    await assert.rejects(() => h1.mount({}, { pluginDir: wrongVersion }), /version=9\.9\.9|1\.0\.6/)
    const h2 = createUnitHarness()
    await assert.rejects(() => h2.mount({}, { pluginDir: wrongName }), /name=@acme\/openviking-clone|@openviking\/dsh-memory-plugin@1\.0\.6/)
  } finally {
    rmSync(wrongVersion, { recursive: true, force: true })
    rmSync(wrongName, { recursive: true, force: true })
  }
}

// U8. pending 队列隔离：官方 1.0.6 只读 OPENVIKING_PENDING_DIR / 默认共享目录；
//     适配器不写 process.env，只接受显式专用绝对目录，否则真实路径拒绝接管并给出诊断。
{
  const fixture = mkdtempSync(path.join(tmpdir(), 'dsh-toolbox-mem-valid-fixture-'))
  const dedicated = mkdtempSync(path.join(tmpdir(), 'dsh-toolbox-dedicated-pending-'))
  writeFileSync(path.join(fixture, 'package.json'), JSON.stringify({
    name: '@openviking/dsh-memory-plugin', version: '1.0.6', type: 'module', main: 'index.mjs',
  }))
  writeFileSync(path.join(fixture, 'index.mjs'), [
    'export const name = "openviking-memory";',
    'export const inject = [];',
    'export function apply() {}',
    '',
  ].join('\n'))
  const homeBase = process.platform === 'win32' ? 'C:\\Users\\tester' : '/home/tester'
  const envBase = process.platform === 'win32' ? { USERPROFILE: homeBase } : { HOME: homeBase }
  const defaultPending = path.join(homeBase, '.openviking', 'pending')
  try {
    // 纯校验函数：缺省 / 相对 / 首尾空白 / 默认共享目录（含等价的 .. 与尾部分隔符）都拒绝。
    const missing = checkPendingQueueEnv({ ...envBase }, process.platform)
    assert.equal(missing.ok, false)
    assert.match(missing.reason, /未设置 OPENVIKING_PENDING_DIR/)
    const relative = checkPendingQueueEnv({ ...envBase, OPENVIKING_PENDING_DIR: path.join('relative', 'pending') }, process.platform)
    assert.equal(relative.ok, false)
    assert.match(relative.reason, /必须是绝对路径/)
    const padded = checkPendingQueueEnv({ ...envBase, OPENVIKING_PENDING_DIR: ` ${dedicated} ` }, process.platform)
    assert.equal(padded.ok, false)
    assert.match(padded.reason, /首尾空白/)
    for (const badDefault of [defaultPending, `${defaultPending}${path.sep}`, path.join(defaultPending, '..', 'pending')]) {
      const shared = checkPendingQueueEnv({ ...envBase, OPENVIKING_PENDING_DIR: badDefault }, process.platform)
      assert.equal(shared.ok, false, `不得接受默认共享目录：${badDefault}`)
      assert.match(shared.reason, /不得指向官方默认共享目录/)
    }
    if (process.platform === 'win32') {
      const caseVariant = checkPendingQueueEnv({
        ...envBase,
        OPENVIKING_PENDING_DIR: defaultPending.toLowerCase(),
      }, process.platform)
      assert.equal(caseVariant.ok, false, 'Windows 大小写变体也不得绕过默认目录检查')
    }
    const good = checkPendingQueueEnv({ ...envBase, OPENVIKING_PENDING_DIR: dedicated }, process.platform)
    assert.equal(good.ok, true)
    assert.equal(good.dir, path.resolve(dedicated))

    // 真实加载路径（非注入假官方）：不满足隔离时在 apply 前拒绝接管，诊断含部署要求。
    const envBefore = process.env.OPENVIKING_PENDING_DIR
    const hMissing = createUnitHarness()
    await assert.rejects(
      () => hMissing.mount({}, { pluginDir: fixture, env: { ...envBase } }),
      error => error.message.includes('pending 队列隔离') && error.message.includes('OPENVIKING_PENDING_DIR') && error.message.includes('专用的绝对目录'),
    )
    assert.equal(process.env.OPENVIKING_PENDING_DIR, envBefore, '适配器不得写入 process.env')
    const hShared = createUnitHarness()
    await assert.rejects(
      () => hShared.mount({}, { pluginDir: fixture, env: { ...envBase, OPENVIKING_PENDING_DIR: defaultPending } }),
      /不得指向官方默认共享目录/,
    )
    assert.equal(process.env.OPENVIKING_PENDING_DIR, envBefore)
    const hGood = createUnitHarness()
    const mounted = await hGood.mount({}, { pluginDir: fixture, env: { ...envBase, OPENVIKING_PENDING_DIR: dedicated } })
    assert.equal(typeof mounted.fiber?.dispose, 'function', '专用绝对目录应能正常挂载真实加载路径')
    await hGood.disposeAdapter(mounted.fiber)
    assert.equal(process.env.OPENVIKING_PENDING_DIR, envBefore, '成功路径也不得写入 process.env')
  } finally {
    rmSync(fixture, { recursive: true, force: true })
    rmSync(dedicated, { recursive: true, force: true })
  }
}

console.log('lib/memory.js: deterministic injected-official gate assertions passed')

if (OFFICIAL_ENABLED) {
const { registerHooks } = await import('node:module')
if (typeof registerHooks !== 'function') {
  throw new Error('真实官方流程测试需要 Node >=22.15 的 module.registerHooks；当前 Node 不提供。')
}

const TMP = mkdtempSync(path.join(tmpdir(), 'dsh-toolbox-memory-'))
const WORKSPACE = path.join(TMP, 'workspace')
const OV_HOME = path.join(TMP, 'ov-home')
const STATE_DIR = path.join(TMP, 'hook-state')
const PENDING_DIR = path.join(TMP, 'pending')
const USER_HOME = path.join(TMP, 'user-home')
const LEGACY_PENDING_DIR = path.join(USER_HOME, '.openviking', 'pending')
const LEGACY_PENDING_FILE = path.join(LEGACY_PENDING_DIR, 'legacy-old-official.json')
const OLD_PENDING_MARKER = 'OLD-OFFICIAL-PENDING-MARKER'
for (const dir of [WORKSPACE, OV_HOME, STATE_DIR, USER_HOME, LEGACY_PENDING_DIR]) mkdirSync(dir, { recursive: true })
// 模拟旧官方插件留在默认共享 pending 目录（~/.openviking/pending）的离线队列。
writeFileSync(LEGACY_PENDING_FILE, JSON.stringify({
  type: 'addMessage',
  sessionId: 'dsh-old-official-session',
  payload: { messages: [{ role: 'user', parts: [{ type: 'text', text: OLD_PENDING_MARKER }], created_at: new Date().toISOString() }] },
  createdAt: Date.now(),
  retries: 0,
  dedupKey: 'legacy-old-official',
}))

// 与测试宿主隔离：不读真实 ~/.openviking 配置，不写真实 hook-state/pending。
Object.assign(process.env, {
  OPENVIKING_CREDENTIAL_SOURCE: 'env',
  OPENVIKING_URL: 'http://openviking.test.invalid',
  OPENVIKING_API_KEY: 'test-key',
  OPENVIKING_AUTH_MODE: 'api_key',
  OPENVIKING_PEER_ID: 'test-peer',
  OPENVIKING_WORKSPACE_PEER: 'false',
  OPENVIKING_HOME: OV_HOME,
  OPENVIKING_HOOK_STATE_DIR: STATE_DIR,
  OPENVIKING_STATE_DIR: STATE_DIR,
  OPENVIKING_PENDING_DIR: PENDING_DIR,
  USERPROFILE: USER_HOME,
  HOME: USER_HOME,
  OPENVIKING_RECALL_COMPRESS: 'off',
  OPENVIKING_LOG_LEVEL: 'silent',
  OPENVIKING_DEBUG: 'false',
})

const STUBS = {
  '@deepseek-ai/dsh-llm': [
    'export function createUserMessage(input = {}) {',
    '  return { role: "user", content: input.content ?? [], ...(input.source ? { source: input.source } : {}) }',
    '}',
    'export class BlockAssembler { push() {} blocks() { return [] } }',
    'export function boundContextSummary(text) { return { text: String(text ?? "") } }',
  ].join('\n'),
  '@deepseek-ai/dsh-mcp-client': 'export const name = "mcp-client"; export function apply() {}',
  '@deepseek-ai/dsh-skill-filesystem': 'export const name = "skill-filesystem"; export function apply() {}',
}
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (Object.hasOwn(STUBS, specifier)) {
      return { url: `data:text/javascript,${encodeURIComponent(STUBS[specifier])}`, shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
})

// 验证官方 1.0.6 的真实配置解析：即使插件配置里写了 pendingDir 也会被丢弃，
// 因此 pending 队列隔离只能靠部署环境的 OPENVIKING_PENDING_DIR（适配器校验并 fail-closed）。
{
  const explicit = process.env.DSH_TOOLBOX_OPENVIKING_PLUGIN?.trim()
  const profileDir = process.env.DSH_PROFILE_DIR?.trim()
  let officialDir = ''
  if (explicit) {
    const resolved = path.resolve(explicit)
    officialDir = /\.(?:mjs|js|cjs)$/i.test(resolved) ? path.dirname(resolved) : resolved
  } else if (profileDir) {
    officialDir = path.join(profileDir, 'node_modules', '@openviking', 'dsh-memory-plugin')
  }
  const configPath = officialDir ? path.join(officialDir, 'config.mjs') : ''
  if (configPath && existsSync(configPath)) {
    const { resolveConfig } = await import(pathToFileURL(configPath).href)
    const resolved = resolveConfig({ pendingDir: path.join(TMP, 'config-pending') }, process.env, WORKSPACE)
    assert.equal(Object.hasOwn(resolved, 'pendingDir'), false, '官方 1.0.6 resolveConfig 不得传播插件配置的 pendingDir')
  }
  // 对照：把同格式旧 pending 文件放在显式指向的目录，官方 replayPending 会重放它；
  // 证明上面的“未重放”不是无效 fixture 造成的假阴性。
  const queuePath = officialDir ? path.join(officialDir, 'shared', 'pending-queue.mjs') : ''
  if (queuePath && existsSync(queuePath)) {
    const { replayPending } = await import(pathToFileURL(queuePath).href)
    const controlDir = path.join(TMP, 'control-old-pending')
    mkdirSync(controlDir, { recursive: true })
    writeFileSync(path.join(controlDir, 'old.json'), readFileSync(LEGACY_PENDING_FILE, 'utf8'))
    const replayed = []
    const outcome = await replayPending(async (url, init = {}) => {
      replayed.push({ url, body: String(init.body ?? '') })
      return { ok: true, status: 200, result: {} }
    }, () => {}, { pendingDir: controlDir })
    assert.equal(outcome.replayed, 1, '对照旧 pending 文件应可被官方 replayPending 重放')
    assert.ok(replayed.some(call => call.url.includes('/sessions/dsh-old-official-session/messages') && call.body.includes(OLD_PENDING_MARKER)))
  }
}

const PROFILE_MARKER = 'PROFILE-MARKER-42'
const RECALL_MARKER = 'RECALL-MARKER-77'

// ── 假 OpenViking 服务：记录每个请求，按路径返回最小合法响应 ────────────────
const server = {
  calls: [],
  reset() { this.calls = [] },
}

function jsonResponse(status, payload) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: name => (String(name).toLowerCase() === 'content-type' ? 'application/json' : null) },
    async json() { return payload },
  }
}

globalThis.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === 'string' ? input : (input?.url ?? String(input)))
  let body
  if (typeof init.body === 'string' && init.body) {
    try { body = JSON.parse(init.body) } catch { body = init.body }
  }
  server.calls.push({
    method: (init.method ?? 'GET').toUpperCase(),
    path: url.pathname,
    query: Object.fromEntries(url.searchParams),
    body,
    url: url.href,
  })
  if (url.pathname === '/api/v1/system/status') {
    return jsonResponse(200, { status: 'ok', result: { user: 'tester' } })
  }
  if (url.pathname === '/api/v1/fs/ls') return jsonResponse(200, { status: 'ok', result: [] })
  if (url.pathname === '/api/v1/content/read') {
    return jsonResponse(200, { status: 'ok', result: PROFILE_MARKER })
  }
  if (url.pathname === '/api/v1/skills') return jsonResponse(200, { status: 'ok', result: { skills: [] } })
  if (url.pathname === '/api/v1/search/search') {
    return jsonResponse(200, { status: 'ok', result: { rendered: RECALL_MARKER, entries: [], digest: '', stats: {} } })
  }
  if (url.pathname === '/api/v1/search/recall' || url.pathname === '/api/v1/search/find') {
    return jsonResponse(200, { status: 'ok', result: {} })
  }
  return jsonResponse(200, { status: 'ok', result: {} })
}

const derivedId = id => `dsh-${id}`

function sessionOfCall(call) {
  const match = call.path.match(/^\/api\/v1\/sessions\/([^/]+)/)
  if (match) return decodeURIComponent(match[1])
  const sid = call.body?.session_id
  return typeof sid === 'string' ? sid : null
}

function callsFor(id) {
  return server.calls.filter(call => sessionOfCall(call) === derivedId(id))
}

function profileReads() {
  // 官方 buildProfileBlock 会读用户根与 peer 根各一次 profile.md；这里按“用户根画像”
  // 计数，每次初始化恰好多一次，避免把合法的 peer scope 读取误判为重复初始化。
  return server.calls.filter(call => call.path === '/api/v1/content/read'
    && typeof call.query?.uri === 'string'
    && call.query.uri.endsWith('/memories/profile.md')
    && !call.query.uri.includes('/peers/'))
}

function pendingEntries() {
  return existsSync(PENDING_DIR) ? readdirSync(PENDING_DIR) : []
}

function assertLegacyPendingUntouched() {
  assert.equal(existsSync(LEGACY_PENDING_FILE), true, '旧官方默认 pending 队列文件不得被适配器消费/删除')
  assert.equal(
    server.calls.some(call => call.path.includes('old-official-session') || JSON.stringify(call.body ?? '').includes(OLD_PENDING_MARKER)),
    false,
    '旧官方默认 pending 队列不得在适配器接管后被重放',
  )
}

// ── 假会话策略：与 Host 的 attach/get/set/lock/detach 契约一致 ──────────────
class FakePolicies {
  #records = new Map()
  #saved = new Map()

  seedSaved(id, flags) { this.#saved.set(id, { ...flags }) }

  attach(agent, source) {
    const id = agent.session.id
    if (this.#records.has(id)) return
    const saved = this.#saved.get(id)
    if (saved) this.#records.set(id, { ...saved })
    else if (source === 'resume') {
      // 老会话没有持久化记录：保留原行为（默认允许并视为已锁定）。
      this.#records.set(id, { locked: true, disableOpenViking: false, disableWebTools: false })
    } else this.#records.set(id, { locked: false, disableOpenViking: false, disableWebTools: false })
  }

  get(id) {
    const record = this.#records.get(id)
    if (!record) throw new Error(`unknown session ${id}`)
    return { ...record }
  }

  set(id, flags) {
    const record = this.#record(id)
    if (record.locked) throw new Error('locked')
    Object.assign(record, flags)
  }

  lock(id) { this.#record(id).locked = true }
  detach(id) { this.#records.delete(id) }

  #record(id) {
    const record = this.#records.get(id)
    if (!record) throw new Error(`unknown session ${id}`)
    return record
  }
}

function isSkillsConfig(config) {
  return Boolean(config && typeof config === 'object'
    && config.providerName === 'openviking'
    && config.includeDefaultRoots === false
    && typeof config.bundledSkillDir === 'string')
}

// ── 最小 Cordis 风格宿主：事件总线 + 作用域 effect + 插件 fiber ──────────────
function createHarness({ options = {}, policies = new FakePolicies() } = {}) {
  server.reset()
  rmSync(PENDING_DIR, { recursive: true, force: true })
  rmSync(STATE_DIR, { recursive: true, force: true })
  mkdirSync(STATE_DIR, { recursive: true })

  const bus = new Map()
  let order = 0
  const liveAgents = []
  const globalPluginCalls = []
  const skillsMounts = []
  const hostFibers = []
  const logger = {
    warnings: [],
    debugs: [],
    warn(message) { this.warnings.push(String(message)) },
    debug(message) { this.debugs.push(String(message)) },
    info() {},
    error(message) { this.warnings.push(String(message)) },
  }
  const toolsSpy = {
    getCalls: [],
    get(name, scope) { this.getCalls.push({ name, scope }); return undefined },
  }
  const sessionsSpy = { get() { return undefined } }
  const agentsService = { list: () => liveAgents.filter(agent => !agent.disposed) }

  function createScope(parent) {
    const scope = { listeners: new Set(), effects: [], children: new Set(), disposed: false }
    parent?.children.add(scope)
    return scope
  }

  function removeListener(entry) {
    const list = bus.get(entry.event)
    const index = list ? list.indexOf(entry) : -1
    if (index >= 0) list.splice(index, 1)
  }

  function addListener(scope, event, fn, opts) {
    const entry = { event, fn, prepend: Boolean(opts?.prepend), order: order++, scope }
    const list = bus.get(event) ?? []
    list.push(entry)
    bus.set(event, list)
    scope.listeners.add(entry)
    return () => { removeListener(entry); scope.listeners.delete(entry) }
  }

  function addEffect(scope, fn, label) {
    const cleanup = fn()
    const entry = { cleanup, label }
    scope.effects.push(entry)
    return () => {
      const index = scope.effects.indexOf(entry)
      if (index >= 0) scope.effects.splice(index, 1)
      return cleanup?.()
    }
  }

  async function disposeScope(scope) {
    if (scope.disposed) return
    scope.disposed = true
    for (const entry of [...scope.listeners]) { removeListener(entry); scope.listeners.delete(entry) }
    for (const entry of [...scope.effects].reverse()) {
      try { await entry.cleanup?.() } catch (error) { logger.warn(`effect ${entry.label}: ${error}`) }
    }
    scope.effects = []
    for (const child of [...scope.children]) {
      if (typeof child.dispose === 'function') await child.dispose()
      else await disposeScope(child)
    }
    scope.children.clear()
  }

  function makeFiber(scope, run) {
    let disposed = false
    let disposing = null
    let ready
    const fiber = {
      get disposed() { return disposed },
      dispose() {
        if (disposing) return disposing
        disposed = true
        disposing = (async () => { await disposeScope(scope) })()
        return disposing
      },
      then(onFulfilled, onRejected) { return ready.then(onFulfilled, onRejected) },
    }
    ready = Promise.resolve().then(run)
    ready.catch(() => {})
    return { fiber, ready }
  }

  function makeCtx(scope) {
    return {
      get(key) {
        if (key === 'logger') return logger
        if (key === 'agents') return agentsService
        if (key === 'tools') return toolsSpy
        if (key === 'sessions') return sessionsSpy
        return undefined
      },
      on(event, fn, opts) { return addListener(scope, event, fn, opts) },
      effect(fn, label) { return addEffect(scope, fn, label) },
      plugin(plugin, config) {
        globalPluginCalls.push({ candidate: plugin, config, scope: 'global' })
        const childScope = createScope(scope)
        const childCtx = makeCtx(childScope)
        const { fiber } = makeFiber(childScope, () => (
          typeof plugin === 'function' ? plugin(childCtx, config) : plugin.apply(childCtx, config)
        ))
        hostFibers.push(fiber)
        return fiber
      },
      get logger() { return logger },
      get tools() { return toolsSpy },
      get sessions() { return sessionsSpy },
      get agents() { return agentsService },
    }
  }

  const hostScope = createScope(null)
  const ctx = makeCtx(hostScope)

  // Host 侧监听器：与 index.js 相同的注册顺序（先于 mountMemory）。
  ctx.on('agent/created', async ({ agent, source }) => { policies.attach(agent, source) })
  ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
    const decision = await next()
    // 与当前 Host 一致：只在 awaited pre-step 中锁定任何非空进入决策。
    if (!signal?.aborted && decision.kind === 'enter' && decision.messages.length > 0) policies.lock(agent.session.id)
    return decision
  })
  ctx.on('agent/disposed', ({ agent }) => {
    const id = agent?.session?.id
    if (typeof id === 'string') policies.detach(id)
  })

  function sorted(event, waterfall = false) {
    const list = [...(bus.get(event) ?? [])]
    if (waterfall) {
      return list.sort((a, b) => (Number(b.prepend) - Number(a.prepend)) || (a.order - b.order))
    }
    return list.sort((a, b) => a.order - b.order)
  }

  async function emitSerial(event, payload) {
    for (const entry of sorted(event)) {
      const result = await entry.fn(payload)
      // Cordis serial：非 undefined 返回值会中断后续监听器。
      if (result !== undefined) break
    }
  }

  function emitSync(event, ...args) {
    for (const entry of sorted(event)) entry.fn(...args)
  }

  async function waterfall(event, payload, base) {
    const entries = sorted(event, true)
    const dispatch = index => {
      if (index >= entries.length) return Promise.resolve(base())
      return Promise.resolve(entries[index].fn(payload, () => dispatch(index + 1)))
    }
    return dispatch(0)
  }

  async function waterfallArgs(event, args, base) {
    const entries = sorted(event, true)
    const dispatch = index => {
      if (index >= entries.length) return Promise.resolve(base())
      return Promise.resolve(entries[index].fn(...args, () => dispatch(index + 1)))
    }
    return dispatch(0)
  }

  async function flush(session) {
    for (const entry of sorted('session/flush')) await entry.fn(session)
  }

  function appendEvent(agent, event) {
    const withTime = { time: Date.now(), ...event }
    agent.sessionEvents.push(withTime)
    emitSync('session/event', agent.session, withTime)
  }

  function userMessage(text) {
    return { role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }
  }

  function assistantMessage(text) {
    return { role: 'assistant', content: [{ type: 'text', text }] }
  }

  function textOf(message) {
    if (typeof message?.content === 'string') return message.content
    return (message?.content ?? []).map(block => block?.text ?? '').join('')
  }

  async function createAgent({ id, source = 'startup', header = {}, status = 'idle' } = {}) {
    const sessionEvents = []
    const session = {
      id,
      header: { cwd: WORKSPACE, ...header },
      snapshotEvents: () => sessionEvents,
    }
    const agent = {
      id,
      status,
      session,
      sessionEvents,
      options: { provider: 'test-provider', model: 'test-model' },
      injected: [],
      disposed: false,
      inject(message) { this.injected.push(message) },
    }
    const agentScope = createScope(null)
    agent.scope = agentScope
    agent.ctx = {
      get(key) { return key === 'logger' ? logger : undefined },
      on(event, fn, opts) { return addListener(agentScope, event, fn, opts) },
      effect(fn, label) { return addEffect(agentScope, fn, label) },
      plugin(candidate, config) {
        const mount = { candidate, config, agent, disposed: false }
        skillsMounts.push(mount)
        let mountDisposed = false
        const fiber = {
          get disposed() { return mountDisposed },
          dispose() {
            if (mountDisposed) return Promise.resolve()
            mountDisposed = true
            mount.disposed = true
            return Promise.resolve()
          },
          then(onFulfilled, onRejected) { return Promise.resolve().then(onFulfilled, onRejected) },
        }
        // 真实 Cordis 中 agent.ctx.plugin 是 agent 作用域的子 fiber。
        agentScope.children.add({ dispose: fiber.dispose })
        return fiber
      },
      get logger() { return logger },
    }
    liveAgents.push(agent)
    await emitSerial('agent/created', { agent, source, signal: new AbortController().signal })
    return agent
  }

  async function preStep(agent, { text, turn = 1, step = 1, claimed = null } = {}) {
    const messages = claimed ? [...claimed] : [...agent.injected.splice(0)]
    const user = text === undefined ? null : userMessage(text)
    if (user) messages.push(user)
    // rc.3 兼容：payload 不携带 messages，适配器必须使用 next() 的最终 decision。
    const payload = { agent, turn, step, signal: new AbortController().signal }
    const decision = await waterfall('agent/pre-step', payload, () => ({ kind: 'enter', messages }))
    return { decision, user }
  }

  async function simulateTurn(agent, text, { turn = 1, claimed = null } = {}) {
    emitSync('session/event', agent.session, { type: 'turn/start', data: { turn }, time: Date.now() })
    const { decision } = await preStep(agent, { text, turn, claimed })
    // rc.3 顺序：pre-step 决策定型后，才把最终 decision.messages 追加为会话事件。
    for (const message of decision.messages ?? []) {
      if (message?.role === 'user') appendEvent(agent, { type: 'user/message', data: message })
    }
    appendEvent(agent, { type: 'assistant/message', data: { message: assistantMessage(`reply-to-${text}`) } })
    await flush(agent.session)
    return decision
  }

  async function disposeAgent(agent) {
    if (agent.disposed) return
    agent.disposed = true
    const index = liveAgents.indexOf(agent)
    if (index >= 0) liveAgents.splice(index, 1)
    await disposeScope(agent.scope)
    emitSync('agent/disposed', { agent })
  }

  async function mount(mountOptions = options) {
    const before = hostFibers.length
    await mountMemory(ctx, mountOptions, policies)
    // fiber 是 thenable；用对象包一层，避免被 async 函数的返回值同化掉。
    return { fiber: hostFibers[before] }
  }

  return {
    ctx, policies, logger, toolsSpy, skillsMounts, globalPluginCalls, hostFibers,
    mount, createAgent, preStep, simulateTurn, disposeAgent, flush, textOf,
    userMessage, assistantMessage, emitSessionEvent: appendEvent, waterfallArgs,
    async disposeAdapter(fiber) { await fiber.dispose() },
  }
}

function assertMarkersOnce(messages, textOf) {
  const texts = messages.map(textOf)
  assert.equal(texts.filter(text => text.includes(PROFILE_MARKER)).length, 1, '首轮画像应恰好注入一次')
  assert.equal(texts.filter(text => text.includes(RECALL_MARKER)).length, 1, '召回应恰好注入一次')
  assert.ok(
    texts.findIndex(text => text.includes(PROFILE_MARKER)) < texts.findIndex(text => text.includes(RECALL_MARKER)),
    '首轮画像应在召回之前',
  )
}

function assertCaptureFor(id, expectedTexts) {
  const batches = callsFor(id).filter(call => /^\/api\/v1\/sessions\/[^/]+\/messages\/batch$/.test(call.path))
  assert.ok(batches.length >= 1, `${id} 应有捕获请求`)
  // 官方按事件批量发送（通常 user 一批、assistant 一批），按出现顺序汇总断言。
  const captured = batches.flatMap(call => call.body?.messages ?? [])
  const roles = expectedTexts.map((_, index) => (index % 2 === 0 ? 'user' : 'assistant'))
  assert.deepEqual(captured.map(message => message.role), roles)
  const serialized = JSON.stringify(captured)
  for (const text of expectedTexts) assert.ok(serialized.includes(text), `捕获消息应包含 ${text}`)
  assert.equal(serialized.includes('openviking-memory'), false, '合成注入消息不得被再次捕获')
  return captured
}

// ═══════════════════════════════════════════════════════════════════════════
// 1. 普通 enabled 会话：空白阶段零处理，首轮画像+召回各一次，初始化只一次
// ═══════════════════════════════════════════════════════════════════════════
{
  const h = createHarness()
  await h.mount({})
  const agent = await h.createAgent({ id: 's-normal', source: 'startup' })
  assert.equal(server.calls.length, 0, '空白创建阶段不得发起记忆请求')
  assert.equal(agent.injected.length, 0, '空白创建阶段不得注入')
  assert.deepEqual(h.skillsMounts, [], '尚未发送时不得挂载 OpenViking skill provider')
  assert.ok(h.globalPluginCalls.some(call => call.config?.transport === 'stdio' && call.config?.serverName === 'openviking'))
  assert.equal(h.globalPluginCalls.some(call => isSkillsConfig(call.config)), false)

  const decision = await h.simulateTurn(agent, 'hello normal memory')
  assertMarkersOnce(decision.messages, h.textOf)
  assert.equal(profileReads().length, 1, '首轮画像只请求一次')
  const searches = callsFor('s-normal').filter(call => call.path === '/api/v1/search/search')
  assert.equal(searches.length, 1)
  assert.equal(searches[0].body.query, 'hello normal memory')
  assert.equal(searches[0].body.session_id, derivedId('s-normal'))
  assertCaptureFor('s-normal', ['hello normal memory', 'reply-to-hello normal memory'])
  assert.equal(h.skillsMounts.length, 1, 'enabled 会话应挂载一次 OpenViking skills')
  assert.equal(h.skillsMounts[0].agent, agent)
  assert.equal(h.skillsMounts[0].config.providerName, 'openviking')
  assert.deepEqual(h.logger.warnings, [])

  const second = await h.simulateTurn(agent, 'second question', { turn: 2 })
  assert.equal(profileReads().length, 1, '第二轮不得重复拉取/初始化画像')
  assert.equal(h.skillsMounts.length, 1, 'skills 只挂载一次')
  assert.equal(second.messages.some(message => h.textOf(message).includes(PROFILE_MARKER)), false)
  assert.equal(second.messages.filter(message => h.textOf(message).includes(RECALL_MARKER)).length, 1)
  assert.equal(callsFor('s-normal').filter(call => call.path === '/api/v1/search/search').length, 2)

  await h.disposeAgent(agent)
  const commits = callsFor('s-normal').filter(call => call.path === `/api/v1/sessions/${derivedId('s-normal')}/commit`)
  assert.ok(commits.length >= 1, '销毁 enabled 会话应触发官方 session/dispose/commit')
  assert.equal(h.skillsMounts[0].disposed, true, '销毁会话应释放其 skill provider')
  assertLegacyPendingUntouched()
}

// ═══════════════════════════════════════════════════════════════════════════
// 2. 禁用 OpenViking：零请求、零注入、零 skill、零 enqueue，含压缩/销毁/工具钩子
// ═══════════════════════════════════════════════════════════════════════════
{
  const h = createHarness()
  await h.mount({})
  const agent = await h.createAgent({ id: 's-disabled', source: 'startup' })
  h.policies.set('s-disabled', { disableOpenViking: true, disableWebTools: false })
  const decision = await h.simulateTurn(agent, 'secret disabled prompt')
  assert.deepEqual(decision.messages.map(message => h.textOf(message)), ['secret disabled prompt'])
  assert.deepEqual(agent.injected, [])

  h.emitSessionEvent(agent, { type: 'user/message', data: h.userMessage('extra user') })
  h.emitSessionEvent(agent, { type: 'tool/call', data: { callId: 'call-1', name: 'mcp__openviking__search' } })
  h.emitSessionEvent(agent, {
    type: 'tool/result',
    data: { message: { role: 'tool', content: [{ type: 'text', text: 'ok' }], source: { kind: 'tool', callId: 'call-1' } } },
  })
  h.emitSessionEvent(agent, { type: 'compaction/start', data: {} })
  h.emitSessionEvent(agent, { type: 'assistant/message', data: { message: h.assistantMessage('unexpected capture') } })
  await h.flush(agent.session)

  const exec = { name: 'bash', arguments: { command: 'cat viking://~/memories/x.md' }, agent }
  let nextCalls = 0
  const allow = await h.waterfallArgs('tools/pre-execute', [exec], async () => { nextCalls++; return { kind: 'allow' } })
  assert.deepEqual(allow, { kind: 'allow' })
  assert.equal(nextCalls, 1)
  const post = await h.waterfallArgs('tools/post-execute', [exec, { ok: true }], async () => {
    nextCalls++
    return { additionalContexts: [] }
  })
  assert.deepEqual(post, { additionalContexts: [] })
  assert.equal(nextCalls, 2)
  const historyExec = { name: 'mcp__openviking__session_history', arguments: {}, agent }
  const executed = await h.waterfallArgs('tools/execute', [historyExec], async () => { nextCalls++; return { kind: 'next' } })
  assert.deepEqual(executed, { kind: 'next' })
  assert.equal(nextCalls, 3)
  assert.deepEqual(h.toolsSpy.getCalls, [], '禁用会话不得进入官方 tools/execute')

  await h.disposeAgent(agent)
  assert.deepEqual(server.calls, [], '禁用会话应为零请求')
  assert.deepEqual(pendingEntries(), [], '禁用会话不得写入 pending 队列')
  assert.deepEqual(h.skillsMounts, [], '禁用会话不得挂载 OpenViking skill provider')
  assert.deepEqual(agent.injected, [])
}

// ═══════════════════════════════════════════════════════════════════════════
// 3. 仅禁 Web 时记忆照常；全禁时记忆关闭
// ═══════════════════════════════════════════════════════════════════════════
{
  const h = createHarness()
  await h.mount({})
  const webOnly = await h.createAgent({ id: 's-web-only', source: 'startup' })
  h.policies.set('s-web-only', { disableOpenViking: false, disableWebTools: true })
  const decision = await h.simulateTurn(webOnly, 'web disabled but memory on')
  assertMarkersOnce(decision.messages, h.textOf)
  assert.equal(profileReads().length, 1)
  assert.equal(callsFor('s-web-only').filter(call => call.path === '/api/v1/search/search').length, 1)
  assertCaptureFor('s-web-only', ['web disabled but memory on', 'reply-to-web disabled but memory on'])
  assert.equal(h.skillsMounts.filter(mount => mount.agent === webOnly).length, 1)

  const baseline = server.calls.length
  const bothOff = await h.createAgent({ id: 's-both-off', source: 'startup' })
  h.policies.set('s-both-off', { disableOpenViking: true, disableWebTools: true })
  const offDecision = await h.simulateTurn(bothOff, 'both off prompt')
  assert.deepEqual(offDecision.messages.map(message => h.textOf(message)), ['both off prompt'])
  await h.disposeAgent(bothOff)
  assert.equal(server.calls.length, baseline, '全禁会话不得新增任何请求')
  assert.equal(h.skillsMounts.filter(mount => mount.agent === bothOff).length, 0)
  await h.disposeAgent(webOnly)
  assert.ok(callsFor('s-web-only').some(call => call.path.endsWith('/commit')))
}

// ═══════════════════════════════════════════════════════════════════════════
// 4. 并行会话：禁用会话零请求，允许会话各自首轮完整且不串会话
// ═══════════════════════════════════════════════════════════════════════════
{
  const h = createHarness()
  await h.mount({})
  const a = await h.createAgent({ id: 's-par-a', source: 'startup' })
  const b = await h.createAgent({ id: 's-par-b', source: 'startup' })
  const c = await h.createAgent({ id: 's-par-c', source: 'startup' })
  h.policies.set('s-par-a', { disableOpenViking: true, disableWebTools: false })
  h.policies.set('s-par-b', { disableOpenViking: false, disableWebTools: true })
  assert.equal(server.calls.length, 0)

  const aDecision = await h.simulateTurn(a, 'alpha secret')
  assert.deepEqual(aDecision.messages.map(message => h.textOf(message)), ['alpha secret'])
  assert.deepEqual(callsFor('s-par-a'), [])

  const [bDecision, cDecision] = await Promise.all([
    h.simulateTurn(b, 'bravo question'),
    h.simulateTurn(c, 'charlie question'),
  ])
  assertMarkersOnce(bDecision.messages, h.textOf)
  assertMarkersOnce(cDecision.messages, h.textOf)
  assert.equal(profileReads().length, 2, '每个 enabled 会话各初始化一次画像')
  assert.equal(callsFor('s-par-a').length, 0)
  assert.equal(callsFor('s-par-b').filter(call => call.path === '/api/v1/search/search').length, 1)
  assert.equal(callsFor('s-par-c').filter(call => call.path === '/api/v1/search/search').length, 1)
  assert.equal(callsFor('s-par-b').find(call => call.path === '/api/v1/search/search').body.query, 'bravo question')
  assert.equal(callsFor('s-par-c').find(call => call.path === '/api/v1/search/search').body.query, 'charlie question')
  assertCaptureFor('s-par-b', ['bravo question', 'reply-to-bravo question'])
  assertCaptureFor('s-par-c', ['charlie question', 'reply-to-charlie question'])
  assert.equal(h.skillsMounts.filter(mount => mount.agent === a).length, 0)
  assert.equal(h.skillsMounts.filter(mount => mount.agent === b).length, 1)
  assert.equal(h.skillsMounts.filter(mount => mount.agent === c).length, 1)

  h.emitSessionEvent(a, { type: 'compaction/start', data: {} })
  await h.flush(a.session)
  await h.disposeAgent(a)
  assert.deepEqual(callsFor('s-par-a'), [])
  await Promise.all([h.disposeAgent(b), h.disposeAgent(c)])
  assert.ok(callsFor('s-par-b').some(call => call.path.endsWith('/commit')))
  assert.ok(callsFor('s-par-c').some(call => call.path.endsWith('/commit')))
}

// ═══════════════════════════════════════════════════════════════════════════
// 5. 恢复：enabled 沿用锁定的允许策略且首轮画像不重复；disabled 恢复零请求
// ═══════════════════════════════════════════════════════════════════════════
{
  const h = createHarness()
  h.policies.seedSaved('s-res-enabled', { locked: true, disableOpenViking: false, disableWebTools: false })
  await h.mount({})
  const agent = await h.createAgent({ id: 's-res-enabled', source: 'resume' })
  assert.equal(profileReads().length, 1, '已锁定允许的恢复会话在 created 时初始化')
  assert.equal(agent.injected.length, 1, '官方 resume 路径通过 inject 交付画像')
  assert.ok(h.textOf(agent.injected[0]).includes(PROFILE_MARKER))
  assert.equal(h.skillsMounts.filter(mount => mount.agent === agent).length, 1)

  const decision = await h.simulateTurn(agent, 'resume question')
  assertMarkersOnce(decision.messages, h.textOf)
  assert.equal(profileReads().length, 1, '恢复后的首轮不得重复拉取画像')
  assert.equal(callsFor('s-res-enabled').filter(call => call.path === '/api/v1/search/search').length, 1)
  assertCaptureFor('s-res-enabled', ['resume question', 'reply-to-resume question'])
  await h.disposeAgent(agent)
  assert.ok(callsFor('s-res-enabled').some(call => call.path.endsWith('/commit')))
}

{
  const h = createHarness()
  h.policies.seedSaved('s-res-disabled', { locked: true, disableOpenViking: true, disableWebTools: false })
  await h.mount({})
  const agent = await h.createAgent({ id: 's-res-disabled', source: 'resume' })
  assert.equal(server.calls.length, 0, 'disabled resume 不得请求画像/重放')
  assert.equal(agent.injected.length, 0)
  assert.equal(h.skillsMounts.length, 0)
  const decision = await h.simulateTurn(agent, 'disabled resume prompt')
  assert.deepEqual(decision.messages.map(message => h.textOf(message)), ['disabled resume prompt'])
  h.emitSessionEvent(agent, { type: 'compaction/start', data: {} })
  await h.flush(agent.session)
  await h.disposeAgent(agent)
  assert.deepEqual(server.calls, [], 'disabled resume 全周期零请求')
  assert.deepEqual(pendingEntries(), [], 'disabled resume 不得入队')
  assert.deepEqual(h.skillsMounts, [])
}

// ═══════════════════════════════════════════════════════════════════════════
// 6. 子智能体：初始化前继承的 disabled 策略让整个子会话零请求；enabled 照常
// ═══════════════════════════════════════════════════════════════════════════
{
  const h = createHarness()
  // 模拟 Host attach 已从父会话继承并锁定策略。
  h.policies.seedSaved('s-sub-disabled', { locked: true, disableOpenViking: true, disableWebTools: false })
  await h.mount({ skipSubagentSessions: true })
  const sub = await h.createAgent({ id: 's-sub-disabled', source: 'subagent', header: { origin: 'subagent' } })
  assert.equal(server.calls.length, 0)
  assert.equal(h.skillsMounts.length, 0)
  const decision = await h.simulateTurn(sub, 'subagent secret')
  assert.deepEqual(decision.messages.map(message => h.textOf(message)), ['subagent secret'])
  await h.disposeAgent(sub)
  assert.deepEqual(server.calls, [])
  assert.deepEqual(pendingEntries(), [])
}

{
  const h = createHarness()
  // 未禁用记忆的父会话派生子代理：策略允许，官方配置 skipSubagentSessions 决定是否处理。
  h.policies.seedSaved('s-sub-enabled', { locked: true, disableOpenViking: false, disableWebTools: false })
  await h.mount({ skipSubagentSessions: false })
  const sub = await h.createAgent({ id: 's-sub-enabled', source: 'subagent', header: { origin: 'subagent' } })
  assert.equal(profileReads().length, 1)
  assert.equal(h.skillsMounts.filter(mount => mount.agent === sub).length, 1)
  const decision = await h.simulateTurn(sub, 'subagent allowed')
  assertMarkersOnce(decision.messages, h.textOf)
  await h.disposeAgent(sub)
  assert.ok(callsFor('s-sub-enabled').some(call => call.path.endsWith('/commit')))
}

// ═══════════════════════════════════════════════════════════════════════════
// 7. 压缩：enabled 触发官方 compactSoon（有请求），disabled 仍零请求（见场景 2/4）
// ═══════════════════════════════════════════════════════════════════════════
{
  const h = createHarness()
  await h.mount({})
  const agent = await h.createAgent({ id: 's-compact', source: 'startup' })
  await h.simulateTurn(agent, 'before compaction')
  const before = callsFor('s-compact').length
  h.emitSessionEvent(agent, { type: 'compaction/start', data: {} })
  await h.flush(agent.session)
  const after = callsFor('s-compact').length
  assert.ok(after > before, 'enabled 会话压缩应进入官方流程并产生请求')
  assert.ok(callsFor('s-compact').some(call => call.path.endsWith('/commit') || call.path.endsWith('/messages/batch')))
  await h.disposeAgent(agent)
}

// ═══════════════════════════════════════════════════════════════════════════
// 8. 离线：enabled 捕获失败时官方入 pending，禁用会话永不入队
// ═══════════════════════════════════════════════════════════════════════════
{
  const h = createHarness()
  await h.mount({})
  const agent = await h.createAgent({ id: 's-offline', source: 'startup' })
  await h.simulateTurn(agent, 'first online prompt')
  // 让后续捕获请求以 503 失败：官方应把未送达消息排队，而不是崩溃或丢事件。
  const original = globalThis.fetch
  const offlineCapture = async (input, init = {}) => {
    const url = String(input)
    if (/\/messages(\/batch)?$/.test(url) || /\/commit$/.test(url)) {
      server.calls.push({ method: 'POST', path: new URL(url).pathname, query: {}, body: undefined, url })
      return jsonResponse(503, { status: 'error', error: { message: 'offline' } })
    }
    return original(input, init)
  }
  globalThis.fetch = offlineCapture
  try {
    await h.simulateTurn(agent, 'offline prompt', { turn: 2 })
  } finally {
    globalThis.fetch = original
  }
  assert.ok(pendingEntries().length > 0, 'enabled 会话离线捕获应写入 pending 队列')
  await h.disposeAgent(agent)
}

// ═══════════════════════════════════════════════════════════════════════════
// 9. 策略读取时机：未知策略 fail-closed；adapter 挂载失败不注册任何监听器
// ═══════════════════════════════════════════════════════════════════════════
{
  const h = createHarness()
  await h.mount({})
  const agent = await h.createAgent({ id: 's-unknown', source: 'startup' })
  // 模拟策略被意外移除：get 抛出未知；adapter 必须 fail-closed 而不崩溃。
  h.policies.get = () => { throw new Error('unknown session') }
  const decision = await h.simulateTurn(agent, 'unknown policy prompt')
  assert.deepEqual(decision.messages.map(message => h.textOf(message)), ['unknown policy prompt'])
  assert.deepEqual(server.calls, [])
  assert.equal(h.skillsMounts.length, 0)
}

// ═══════════════════════════════════════════════════════════════════════════
// 10. 热重载：旧 adapter 卸载清理，新 adapter 在现存会话上恢复而不重发画像
// ═══════════════════════════════════════════════════════════════════════════
{
  const h = createHarness()
  const { fiber: firstFiber } = await h.mount({})
  const live = await h.createAgent({ id: 's-reload', source: 'startup' })
  await h.simulateTurn(live, 'before reload')
  assert.equal(profileReads().length, 1)
  assert.equal(h.skillsMounts.filter(mount => mount.agent === live).length, 1)

  await h.disposeAdapter(firstFiber)
  assert.equal(h.skillsMounts[0].disposed, true, '旧 adapter 卸载应释放它挂在 agent 上的 skill fiber')
  // 旧 adapter 的官方 cleanup 已对 enabled 会话做 dispose；新 adapter 模拟 Host 重新 apply。
  server.reset()
  const { fiber: secondFiber } = await h.mount({})
  // 等 adoption 的异步任务完成
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(profileReads().length, 0, '热重载恢复现存会话不得重发画像请求')
  assert.equal(h.skillsMounts.filter(mount => mount.agent === live && !mount.disposed).length, 1, '新 adapter 重建 scoped skill provider')

  const decision = await h.simulateTurn(live, 'after reload', { turn: 2 })
  assert.equal(decision.messages.some(message => h.textOf(message).includes(PROFILE_MARKER)), false, '热重载后不得重复画像注入')
  assert.equal(decision.messages.filter(message => h.textOf(message).includes(RECALL_MARKER)).length, 1)
  assert.equal(callsFor('s-reload').filter(call => call.path === '/api/v1/search/search').length, 1)
  assertCaptureFor('s-reload', ['after reload', 'reply-to-after reload'])
  await h.disposeAgent(live)
  await h.disposeAdapter(secondFiber)
  assert.ok(server.calls.some(call => sessionOfCall(call) === derivedId('s-reload')))
}

// 清理临时目录（不删真实用户目录）
assertLegacyPendingUntouched()
rmSync(TMP, { recursive: true, force: true })
console.log('lib/memory.js: OpenViking 1.0.6 session gating assertions passed')
} else {
  console.log('memory.test.mjs: deterministic gate tests passed; official OpenViking 1.0.6 flow suite skipped '
    + '(set DSH_TOOLBOX_TEST_OPENVIKING=1 with the active profile, or DSH_TOOLBOX_OPENVIKING_PLUGIN=<dir|entry> to run it).')
}
