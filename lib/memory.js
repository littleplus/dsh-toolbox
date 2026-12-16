/**
 * OpenViking 记忆适配器：复用官方 @openviking/dsh-memory-plugin@1.0.6 的
 * apply / flow / MCP / skills，只按会话策略做门控与生命周期隔离。
 *
 * 关键约束（见 docs/superpowers/specs/2026-12-16-session-switches-design.md）：
 * 1. 官方入口保持唯一：本模块只挂在 dsh-toolbox 下，不修改安装目录，也不影响
 *    官方 MCP 服务启动与其他会话同步。
 * 2. 空白新会话（策略未锁定）不运行任何该会话的记忆处理；首次发送后由 Host
 *    锁定，允许时在首次真实 pre-step 初始化一次官方 agent/created 流程，把画像
 *    与召回一起交给这一轮，禁用时整个会话不进入官方监听器。
 * 3. 策略读取全部同步、逐事件读取不缓存快照；未知会话 fail-closed。
 * 4. 官方 skills provider 被拦截，按 enabled agent 作用域挂载：禁用会话的系统
 *    提示词里不会出现 OpenViking 技能目录，也不可加载。
 */
import { createRequire } from 'node:module'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const OFFICIAL_PACKAGE = '@openviking/dsh-memory-plugin'
const OFFICIAL_VERSION = '1.0.6'
const OFFICIAL_SOURCE = 'openviking-memory'
const OFFICIAL_KIND = `plugin:${OFFICIAL_SOURCE}`
const ADAPTER_NAME = 'toolbox-openviking-adapter'
const require = createRequire(import.meta.url)

function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

function readPackageJson(packageDir) {
  try {
    return JSON.parse(readFileSync(path.join(packageDir, 'package.json'), 'utf8'))
  } catch {
    return null
  }
}

function entryOfPackage(packageDir, pkg) {
  const exported = pkg?.exports?.['.']
  const relative = typeof pkg?.main === 'string'
    ? pkg.main
    : (typeof exported === 'string' ? exported : 'index.mjs')
  return path.resolve(packageDir, relative)
}

/**
 * 动态加载官方 1.0.6。只信任两条解析路径，避免跨 profile 误用其他环境里的包：
 *   1) 本模块正常的 node_modules 解析（生产安装主路径）；
 *   2) 当前活跃 profile 目录（profileContext.dir，或启动器设置的 DSH_PROFILE_DIR）。
 * 测试可用显式 DSH_TOOLBOX_OPENVIKING_PLUGIN 指向固定 fixture/安装目录。
 * 每条路径都校验 package.json 的 name + version，版本不符拒绝接管。
 * @returns {Promise<{ version: string, module: object }>}
 */
async function loadOfficial(ctx, explicitOverride) {
  const tried = []
  const tryDir = async (packageDir, entryOverride) => {
    const pkg = readPackageJson(packageDir)
    if (!pkg) {
      tried.push(`${packageDir} (package.json 不存在或不可读)`)
      return null
    }
    if (pkg.name !== OFFICIAL_PACKAGE || pkg.version !== OFFICIAL_VERSION) {
      tried.push(`${packageDir} (name=${pkg.name ?? '?'}, version=${pkg.version ?? '?'})`)
      return null
    }
    const entry = entryOverride ?? entryOfPackage(packageDir, pkg)
    if (!existsSync(entry)) {
      tried.push(`${packageDir} (入口不存在：${entry})`)
      return null
    }
    const module = await import(pathToFileURL(entry).href)
    if (typeof module.apply !== 'function') throw new Error(`${OFFICIAL_PACKAGE} 缺少 apply 导出`)
    return { version: pkg.version, module }
  }

  // 显式覆盖优先（仅测试/特殊部署；非官方配置字段，绝不进入 options）。
  const override = (typeof explicitOverride === 'string' ? explicitOverride : process.env.DSH_TOOLBOX_OPENVIKING_PLUGIN || '').trim()
  if (override) {
    const resolved = path.resolve(override)
    let isFile = /\.(?:mjs|js|cjs)$/i.test(resolved)
    try { isFile = isFile || statSync(resolved).isFile() } catch { /* 不存在时按目录尝试 */ }
    const found = isFile
      ? await tryDir(path.dirname(resolved), resolved)
      : await tryDir(resolved)
    if (found) return found
    throw new Error(`DSH_TOOLBOX_OPENVIKING_PLUGIN 未指向 ${OFFICIAL_PACKAGE}@${OFFICIAL_VERSION}：${tried.join(', ')}`)
  }

  // 1) 正常安装布局：从本模块所在包解析（生产主路径）。
  try {
    const pkgPath = require.resolve(`${OFFICIAL_PACKAGE}/package.json`)
    const found = await tryDir(path.dirname(pkgPath))
    if (found) return found
  } catch (error) {
    tried.push(`${OFFICIAL_PACKAGE} 正常解析失败：${errorText(error)}`)
  }

  // 2) 当前活跃 profile：只接受 profileContext.dir 或 DSH_PROFILE_DIR 的绝对路径，
  //    绝不遍历其他 profile 或全局 home。
  let activeDir = ''
  try {
    const fromContext = ctx?.get?.('profileContext')?.dir
    if (typeof fromContext === 'string' && path.isAbsolute(fromContext.trim())) activeDir = fromContext.trim()
  } catch {
    // profileContext 不可用时回退到启动器环境变量。
  }
  if (!activeDir) {
    const fromEnv = typeof process.env.DSH_PROFILE_DIR === 'string' ? process.env.DSH_PROFILE_DIR.trim() : ''
    if (fromEnv && path.isAbsolute(fromEnv)) activeDir = fromEnv
  }
  if (activeDir) {
    const found = await tryDir(path.join(activeDir, 'node_modules', ...OFFICIAL_PACKAGE.split('/')))
    if (found) return found
  } else {
    tried.push('无法定位活跃 profile（profileContext.dir 与 DSH_PROFILE_DIR 均不可用）')
  }

  throw new Error(
    `需要当前 profile 安装的 ${OFFICIAL_PACKAGE}@${OFFICIAL_VERSION}；未找到匹配版本。已检查：${tried.join('；')}`,
  )
}

function isSkillsConfig(config) {
  return Boolean(
    config && typeof config === 'object'
    && config.providerName === 'openviking'
    && config.includeDefaultRoots === false
    && typeof config.bundledSkillDir === 'string',
  )
}

function isRealUserMessage(message) {
  // 与官方 promptText 对真实用户输入的口径一致：合成注入/工具结果/技能目录都排除。
  return Boolean(message && message.role === 'user' && (message.source?.kind ?? 'user') === 'user')
}

/**
 * pending 队列隔离预检（部署前置条件）。
 *
 * 官方 1.0.6 的 resolveConfig 只保留 config-schema 中声明的 knob，而 schema
 * 没有 pendingDir；flow 里的 ctx.cfg.pendingDir 实际始终为 undefined。
 * shared/pending-queue.mjs 的 getPendingDir 最终只读 process.env.OPENVIKING_PENDING_DIR，
 * 否则回退到 ~/.openviking/pending（旧官方插件与其他 harness/profile 共用）。
 * 适配器不修改进程环境，因此要求部署时显式提供专用绝对目录，并拒绝缺省/相对/
 * 默认共享目录；不满足时不接管（fail-closed），旧队列不会被适配器触发的 sessionStart 重放。
 */
export function checkPendingQueueEnv(env = process.env, platform = process.platform) {
  const flavour = platform === 'win32' ? path.win32 : path.posix
  const rawHome = platform === 'win32' ? env?.USERPROFILE : env?.HOME
  const home = typeof rawHome === 'string' && rawHome.trim() ? rawHome.trim() : homedir()
  const defaultDir = flavour.resolve(flavour.join(home, '.openviking', 'pending'))
  const raw = env?.OPENVIKING_PENDING_DIR
  if (typeof raw !== 'string' || !raw.trim()) {
    return { ok: false, defaultDir, reason: `未设置 OPENVIKING_PENDING_DIR，官方会回退到共享目录 ${defaultDir}` }
  }
  if (raw !== raw.trim()) {
    return { ok: false, defaultDir, reason: 'OPENVIKING_PENDING_DIR 含首尾空白，官方会按字面路径使用' }
  }
  if (!flavour.isAbsolute(raw)) {
    return { ok: false, defaultDir, reason: `OPENVIKING_PENDING_DIR 必须是绝对路径：${raw}` }
  }
  const resolved = flavour.resolve(raw)
  const comparable = value => (platform === 'win32' ? value.toLowerCase() : value)
  if (comparable(resolved) === comparable(defaultDir)) {
    return { ok: false, defaultDir, reason: `OPENVIKING_PENDING_DIR 不得指向官方默认共享目录 ${defaultDir}` }
  }
  return { ok: true, dir: resolved, defaultDir }
}

function hasOfficialMessage(agent) {
  let events = []
  try {
    events = agent?.session?.snapshotEvents?.() ?? []
  } catch {
    return false
  }
  for (const event of events) {
    if (event?.type !== 'user/message') continue
    const source = event.data?.source
    if (!source) continue
    if (source.kind === OFFICIAL_KIND) return true
    if (source.kind === 'plugin' && source.plugin === OFFICIAL_SOURCE) return true
  }
  return false
}

/**
 * 在一个真实的 Cordis 子作用域上装配适配器。
 * @param {object} inner 适配器子插件的上下文（已注入官方 inject 依赖）。
 * @param {object} official 官方模块导出。
 * @param {object} options 原始官方配置（直接交给官方 resolveConfig）。
 * @param {{ get: Function, lock?: Function }} policies 会话策略。
 */
function setupAdapter(inner, official, options, policies) {
  const states = new Map()
  const skillState = { candidate: null, config: null }
  let disposed = false
  const original = { created: null, preStep: null }

  const warn = message => {
    try {
      const logger = inner.get?.('logger') ?? inner.logger
      if (typeof logger?.warn === 'function') return logger.warn(`[toolbox:memory] ${message}`)
    } catch {
      // logger 不可用时不阻断记忆流程。
    }
  }

  function readPolicy(id) {
    if (typeof id !== 'string' || id.length === 0) return null
    try {
      const snapshot = policies.get(id)
      return snapshot && typeof snapshot === 'object' ? snapshot : null
    } catch {
      // 未知会话/读取失败：fail-closed，不运行官方逻辑。
      return null
    }
  }

  function memoryAllowed(id) {
    const snapshot = readPolicy(id)
    // 严格只允许明确的 false；缺失/未知/非布尔值一律按不可用以防泄漏或误捕获。
    return snapshot !== null && snapshot.locked === true && snapshot.disableOpenViking === false
  }

  function stateFor(id, agent) {
    let state = states.get(id)
    if (!state) {
      state = {
        agent,
        source: 'startup',
        phase: 'deferred', // deferred | starting | ready
        initPromise: null,
        skillsFiber: null,
        skillsAttempted: false,
        pendingProfile: null,
        adopted: false,
      }
      states.set(id, state)
    } else if (state.agent !== agent) {
      state.agent = agent
    }
    return state
  }

  async function mountSkills(state, agent) {
    if (state.skillsAttempted || state.skillsFiber || disposed) return
    if (!skillState.candidate || !skillState.config) return
    const scope = agent?.ctx
    if (!scope || typeof scope.plugin !== 'function') return
    state.skillsAttempted = true
    try {
      const fiber = scope.plugin(skillState.candidate, { ...skillState.config })
      state.skillsFiber = fiber ?? null
      await fiber
    } catch (error) {
      state.skillsFiber = null
      warn(`挂载 OpenViking 技能失败：${errorText(error)}`)
    }
  }

  function releaseSkills(state) {
    const fiber = state.skillsFiber
    state.skillsFiber = null
    if (!fiber || typeof fiber.dispose !== 'function') return undefined
    try {
      return fiber.dispose()
    } catch (error) {
      warn(`释放 OpenViking 技能失败：${errorText(error)}`)
      return undefined
    }
  }

  // 首次发送后的延迟初始化：用真实 agent 的 Proxy 捕获官方 agent/created 的注入，
  // 让画像在本次 pre-step 决策中交付（官方正常流程是在 created 时 inject 到下一个 step）。
  function startDeferred(agent, state) {
    if (state.phase === 'ready') return Promise.resolve()
    if (state.phase === 'starting') return state.initPromise
    state.phase = 'starting'
    let captured = null
    const proxy = new Proxy(agent, {
      get(target, prop, receiver) {
        if (prop === 'status') return 'idle'
        if (prop === 'inject') {
          return message => { if (captured == null) captured = message }
        }
        const value = Reflect.get(target, prop, receiver)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
    const task = (async () => {
      await mountSkills(state, agent)
      if (typeof original.created === 'function') {
        // 这里刻意不转发 pre-step 的 host signal：官方 created 会把 signal 传给
        // untilAborted 并在 aborted 时提前返回、且跳过 inject，导致已捕获的画像被
        // 官方丢弃；延迟初始化需要拿到画像并暂存到下一轮，因此 created 保持无 signal。
        // host signal 仍原样转发给官方 pre-step（由 preStepWrapper 直接传入 payload）。
        await original.created({ agent: proxy, source: state.source ?? 'startup', signal: undefined })
      }
      state.phase = 'ready'
      // 画像先落到会话级的单一暂存槽：若当前 pre-step 随后被中止，下一轮仍能拿到；
      // 若下一轮已并发等待同一个初始化 Promise，也只会由先恢复且未中止的 pre-step 取走一次。
      if (captured && state.pendingProfile == null) state.pendingProfile = captured
    })().catch(error => {
      warn(`延迟初始化 OpenViking 失败：${errorText(error)}`)
      state.phase = 'deferred'
    })
    state.initPromise = task
    return task
  }

  // 已锁定允许的会话在 agent/created 立即走官方原逻辑（恢复/子智能体/重建）。
  function startImmediate(payload, state) {
    if (state.phase === 'ready') return Promise.resolve()
    if (state.phase === 'starting') return state.initPromise
    state.phase = 'starting'
    const task = (async () => {
      await mountSkills(state, payload.agent)
      if (typeof original.created === 'function') await original.created(payload)
      state.phase = 'ready'
    })().catch(error => {
      warn(`初始化 OpenViking 失败：${errorText(error)}`)
      state.phase = 'deferred'
    })
    state.initPromise = task
    return task
  }

  // 热重载恢复：旧 adapter 已销毁，现存 enabled 会话不会重新收到 agent/created。
  // 若日志里已有官方插件消息，用非 idle 假态走官方 created 分支：只恢复 open/dispose
  // 跟踪并重放 pending，不重新拉取/注入画像。
  function adoptExistingAgent(agent, state) {
    state.phase = 'starting'
    state.adopted = true
    const proxy = new Proxy(agent, {
      get(target, prop, receiver) {
        if (prop === 'status') return 'running'
        if (prop === 'inject') return () => {}
        const value = Reflect.get(target, prop, receiver)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
    const task = (async () => {
      await mountSkills(state, agent)
      if (typeof original.created === 'function') {
        await original.created({ agent: proxy, source: 'resume', signal: undefined })
      }
      state.phase = 'ready'
      return null
    })().catch(error => {
      warn(`恢复 OpenViking 现存会话失败：${errorText(error)}`)
      state.phase = 'deferred'
      return null
    })
    state.initPromise = task
    return task
  }

  // ── 事件门控：所有官方监听器都经 facade 包一层，逐事件同步读策略 ──────────
  async function createdWrapper(payload) {
    const agent = payload?.agent
    const id = agent?.session?.id
    if (!id) return undefined
    const state = stateFor(id, agent)
    if (typeof payload?.source === 'string') state.source = payload.source
    const snapshot = readPolicy(id)
    if (!snapshot || snapshot.locked !== true) return undefined // 空白阶段：不处理
    if (snapshot.disableOpenViking !== false) return undefined // 禁用或策略异常：完全不进入官方流程
    await startImmediate(payload, state)
    // 宿主 serial 分发约定：监听器必须 resolve 为 undefined。
    return undefined
  }

  async function preStepWrapper(payload, next) {
    // 先拿到最终 decision：payload.messages 不保证存在，且其他插件/技能目录已装配完。
    const decision = await next()
    try {
      const agent = payload?.agent
      const id = agent?.session?.id
      if (!id) return decision
      if (decision?.kind !== 'enter' || payload?.signal?.aborted) return decision
      // Host 在 pre-step 内已完成锁定/拒绝；这里只读取已接受的最终策略，绝不自行补锁，
      // 以免绕过 Host 对未确认空白会话的拒绝或抛错语义。
      const snapshot = readPolicy(id)
      if (!snapshot || snapshot.locked !== true || snapshot.disableOpenViking !== false) return decision
      const state = stateFor(id, agent)
      if (state.phase === 'deferred') {
        await startDeferred(agent, state)
      } else if (state.phase === 'starting') {
        await state.initPromise
      }
      // 被中止的 pre-step 不消费画像，保留在同一暂存槽等待下一轮。
      if (payload?.signal?.aborted) return decision
      let prepared = decision
      if (state.pendingProfile) {
        const profileMessage = state.pendingProfile
        state.pendingProfile = null
        prepared = { ...decision, messages: [...decision.messages, profileMessage] }
      }
      if (typeof original.preStep !== 'function') return prepared
      // 官方处理器需要调用 next() 拿 decision；这里给它已装配好的 cached 版本，
      // 绝不再次触发真实瀑布链。
      return await original.preStep(payload, async () => prepared)
    } catch (error) {
      warn(`pre-step 记忆处理失败：${errorText(error)}`)
      return decision
    }
  }

  function sessionEventWrapper(session, event) {
    if (!memoryAllowed(session?.id)) return undefined
    return original.sessionEvent?.(session, event)
  }

  async function sessionFlushWrapper(session) {
    if (!memoryAllowed(session?.id)) return undefined
    return original.sessionFlush?.(session)
  }

  async function preExecuteWrapper(exec, next) {
    if (!memoryAllowed(exec?.agent?.session?.id)) return next()
    return original.preExecute ? original.preExecute(exec, next) : next()
  }

  async function postExecuteWrapper(exec, result, next) {
    if (!memoryAllowed(exec?.agent?.session?.id)) return next()
    return original.postExecute ? original.postExecute(exec, result, next) : next()
  }

  async function executeWrapper(exec, next) {
    if (!memoryAllowed(exec?.agent?.session?.id)) return next()
    return original.execute ? original.execute(exec, next) : next()
  }

  function gatedOn(event, listener, options) {
    if (event === 'agent/created') {
      original.created = listener
      return inner.on('agent/created', createdWrapper, options)
    }
    if (event === 'agent/pre-step') {
      original.preStep = listener
      return inner.on('agent/pre-step', preStepWrapper, options)
    }
    if (event === 'session/event') {
      original.sessionEvent = listener
      return inner.on('session/event', sessionEventWrapper, options)
    }
    if (event === 'session/flush') {
      original.sessionFlush = listener
      return inner.on('session/flush', sessionFlushWrapper, options)
    }
    if (event === 'tools/pre-execute') {
      original.preExecute = listener
      return inner.on('tools/pre-execute', preExecuteWrapper, options)
    }
    if (event === 'tools/post-execute') {
      original.postExecute = listener
      return inner.on('tools/post-execute', postExecuteWrapper, options)
    }
    if (event === 'tools/execute') {
      original.execute = listener
      return inner.on('tools/execute', executeWrapper, options)
    }
    return inner.on(event, listener, options)
  }

  function gatedPlugin(candidate, config) {
    if (isSkillsConfig(config)) {
      // 不全局挂载：改为每个 enabled agent 的 scoped ctx 挂载，禁用会话看不到技能。
      skillState.candidate = candidate
      skillState.config = { ...config }
      return { dispose() {} }
    }
    return inner.plugin(candidate, config)
  }

  const facade = new Proxy(inner, {
    get(target, prop) {
      if (prop === 'on') return gatedOn
      if (prop === 'plugin') return gatedPlugin
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })

  official.apply(facade, options)

  // 适配器卸载：释放我们挂在 agent 作用域上的 skill fiber；官方自身 effect 会结束
  // 它 open 的 enabled 会话。禁用会话从未进入官方 open，因此不会产生任何请求。
  inner.effect(() => async () => {
    disposed = true
    for (const state of states.values()) {
      try { await releaseSkills(state) } catch { /* ignore */ }
    }
    states.clear()
  }, 'toolbox:memory scoped skills')

  inner.on('agent/disposed', ({ agent } = {}) => {
    const id = agent?.session?.id
    if (typeof id !== 'string') return
    const state = states.get(id)
    if (state && state.agent === agent) states.delete(id)
  })

  // 热重载/首次接入后，接管已存在的 enabled 会话（禁用会话绝不触碰）。
  let existing = []
  try {
    existing = inner.get?.('agents')?.list?.() ?? inner.agents?.list?.() ?? []
  } catch {
    existing = []
  }
  if (Array.isArray(existing)) {
    for (const agent of existing) {
      const id = agent?.session?.id
      if (!id || states.has(id)) continue
      const snapshot = readPolicy(id)
      if (!snapshot || snapshot.locked !== true || snapshot.disableOpenViking !== false) continue
      const state = stateFor(id, agent)
      state.source = 'resume'
      if (hasOfficialMessage(agent)) {
        // 后台恢复：下一次 pre-step 会 await initPromise；不阻塞宿主 apply。
        adoptExistingAgent(agent, state)
      }
    }
  }
}

/**
 * 为 toolbox 挂载按会话门控的 OpenViking 官方插件。
 * @param {object} ctx dsh-toolbox 的 Cordis 上下文。
 * @param {object} options 原始官方插件配置（直接交给官方 resolveConfig）。
 * @param {{ get: Function, lock?: Function }} policies 会话策略读取器。
 * @param {{ official?: { version: string, module: object }, loadOfficial?: Function, pluginDir?: string }} [deps]
 *   仅供测试注入官方模块或显式 fixture 目录；宿主调用时省略。
 */
export async function mountMemory(ctx, options = {}, policies, deps = {}) {
  if (!ctx || typeof ctx.plugin !== 'function') throw new Error('mountMemory 需要可用的宿主插件上下文')
  if (!policies || typeof policies.get !== 'function') throw new Error('mountMemory 需要会话策略读取器')
  let official
  if (typeof deps?.loadOfficial === 'function') official = await deps.loadOfficial({ ctx })
  else if (deps?.official) official = deps.official
  else official = await loadOfficial(ctx, deps?.pluginDir)
  if (!official?.module || typeof official.module.apply !== 'function') {
    throw new Error('OpenViking 官方模块无效：缺少 apply 导出')
  }
  if (official.version !== undefined && official.version !== OFFICIAL_VERSION) {
    throw new Error(`只支持 ${OFFICIAL_PACKAGE}@${OFFICIAL_VERSION}，收到 ${official.version}`)
  }
  // 真实官方路径必须满足 pending 队列隔离；注入假官方的确定性单测不经过真实 pending 队列。
  const injected = Boolean(deps?.official || typeof deps?.loadOfficial === 'function')
  if (!injected) {
    const pending = checkPendingQueueEnv(deps?.env ?? process.env)
    if (!pending.ok) {
      throw new Error(
        `OpenViking 记忆未接管：pending 队列隔离未满足（${pending.reason}）。`
        + `${OFFICIAL_PACKAGE}@${OFFICIAL_VERSION} 不会从插件配置读取 pendingDir，只读取进程环境 OPENVIKING_PENDING_DIR，`
        + `否则使用默认共享目录 ${pending.defaultDir}。请在部署时为每个活跃 profile 显式设置 OPENVIKING_PENDING_DIR `
        + '为专用的绝对目录（不得是默认共享目录），避免旧官方 pending 在接管后被重放。',
      )
    }
  }
  const input = options && typeof options === 'object' ? { ...options } : {}
  const inject = Array.isArray(official.module.inject)
    ? [...new Set(official.module.inject)]
    : ['agents', 'sessions', 'tools']
  await ctx.plugin({
    name: ADAPTER_NAME,
    inject,
    apply(inner) {
      setupAdapter(inner, official.module, input, policies)
    },
  })
  return { version: official.version }
}
