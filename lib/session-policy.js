/**
 * 会话策略存储：每个会话两个独立的禁用开关，以及“首次发送后锁定”的状态。
 *
 * 生命周期（与 DSH 0.3 的 Agent/Session 契约对齐）：
 * - 新建空白会话（attach 来源 `startup`）默认两个开关都是 false、未锁定；附着时即写入
 *   每会话受管草稿记录（`locked:false, managed:true` 及当前已确认开关），`set` 也原子
 *   更新草稿，写盘失败抛错且不改变生效状态；草稿始终不锁定，冷恢复仍保持未锁定并保留
 *   已确认的禁用选择（不重置回允许，也不因日志已有 turn/start 就当成旧会话锁定允许）；
 *   同一个活着的 Agent 对象（进程内 WeakMap 记忆）与草稿记录一致，热加载保留选择；
 * - 首次发送时由 Host 调 `lock(id)`：先把同会话文件原子替换为 `locked:true` 的锁定策略，
 *   成功后才在内存里生效；写盘失败会抛错且保持未锁定草稿，Host 必须阻止发送；
 * - 恢复（`resume` 等）已锁定会话沿用落盘策略并拒绝再改；只有完全没有任何受管记录/
 *   内存记忆的已开始旧会话才按原行为（两个都允许）锁定；没有标记的旧空白会话首次
 *   attach 后登记为受管草稿并保持未锁定；
 * - 子智能体以及带父会话的 side/rewind 派生会话在创建/恢复时继承已有父策略并立即
 *   锁定（父策略可以从已附着内存、同一 live Agent 的进程内记忆或父会话持久化记录
 *   解析）；派生会话已有同 id 持久化记录时优先保留该记录，即使 source 是 startup；
 * - `detach(id)` 只解除当前附着/内存条目，落盘记录保留给之后的恢复。
 *
 * 持久化只包含会话 id 与策略快照，不含对话内容或会话头里的其它字段。
 * 采用每会话一个原子文件：`<profileContext.dir>/state/toolbox/sessions/<sha256(id)>.json`；
 * 两个策略实例写不同会话互不覆盖。同时兼容读取旧版合并文件
 * `state/toolbox/session-policies.json`（v1）；同 id 时每会话文件优先，旧文件只读不动。
 * 测试必须传入临时 profile 目录，不提供环境变量/真实 profile 的隐式回退。
 */

import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

/** 旧版整表文件的格式版本（只读兼容）。 */
const LEGACY_STORE_VERSION = 1
/** 每会话单记录文件的格式版本。 */
const RECORD_VERSION = 2
/** 状态目录相对于 profile 根目录；与配置、会话日志分开。 */
const STATE_PARTS = ['state', 'toolbox']
const LEGACY_STORE_FILE = 'session-policies.json'
const SESSIONS_DIR = 'sessions'

const FLAG_KEYS = ['disableOpenViking', 'disableWebTools']
const START_SOURCES = new Set(['startup'])
const CONTINUE_SOURCES = new Set(['resume', 'clear', 'compact'])
// 这些 origin 带 parentSession 时是从父会话派生的会话，不是新的独立空白对话。
const DERIVED_ORIGINS = new Set(['subagent', 'rewind', 'side'])

/**
 * 同一个活 Agent 对象跨插件热加载（模块重新求值）仍保留的进程内记忆。
 * 用 Symbol.for 挂在 globalThis 上，避免 HMR 换掉模块实例后丢失；WeakMap 键是
 * Agent 对象本身。受管草稿已经持久化，这里保留热加载同活对象的最新确认选择，并在
 * 落盘草稿意外缺失时作为同一进程的补充；冷恢复的新 Agent 对象不命中而读取落盘草稿。
 */
const MEMORY_KEY = Symbol.for('@littleplus/dsh-toolbox/session-policy.agent-memory')
const agentMemory = globalThis[MEMORY_KEY] instanceof WeakMap
  ? globalThis[MEMORY_KEY]
  : (globalThis[MEMORY_KEY] = new WeakMap())

function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

/** 对外返回的稳定快照；每次都是独立副本，调用方改它不会污染内部状态。 */
function snapshotOf(state) {
  return {
    locked: state.locked === true,
    disableOpenViking: state.disableOpenViking === true,
    disableWebTools: state.disableWebTools === true,
  }
}

function flagsOf(state) {
  return {
    disableOpenViking: state.disableOpenViking === true,
    disableWebTools: state.disableWebTools === true,
  }
}

function sameState(left, right) {
  return left !== undefined
    && left.locked === right.locked
    && left.disableOpenViking === right.disableOpenViking
    && left.disableWebTools === right.disableWebTools
}

function unknownSession(id) {
  return new Error(`unknown session: ${String(id)} (not attached)`)
}

/** 会话 id 映射到安全、与大小写无关冲突隔离的文件名。 */
function sessionFileName(id) {
  return `${createHash('sha256').update(id, 'utf8').digest('hex')}.json`
}

/** 校验一条记录的基础策略字段；v1 只接受 locked:true，v2 另允许带 managed 的草稿。 */
function normalizeStoredRecord(record, where) {
  if (record === null || typeof record !== 'object' || Array.isArray(record)
    || typeof record.locked !== 'boolean'
    || typeof record.disableOpenViking !== 'boolean'
    || typeof record.disableWebTools !== 'boolean') {
    throw new Error(`会话策略记录不合法（${where}）：所有字段必须是布尔值`)
  }
  return {
    locked: record.locked === true,
    disableOpenViking: record.disableOpenViking,
    disableWebTools: record.disableWebTools,
  }
}

/**
 * 创建会话策略表。
 * 返回的方法都是同步的：Host 在 agent/created、Remote 保存与首发 waterfall 里同步调用，
 * 不会出现同一进程内两个操作各写一半的交错。
 *
 * @param {object} ctx 插件上下文；通过 `ctx.get('profileContext')` 取得 profile 目录。
 * @returns {{
 *   attach: (agent: object, source: string) => {locked: boolean, disableOpenViking: boolean, disableWebTools: boolean},
 *   detach: (id: string) => void,
 *   get: (id: string) => {locked: boolean, disableOpenViking: boolean, disableWebTools: boolean},
 *   set: (id: string, flags: {disableOpenViking?: boolean, disableWebTools?: boolean}) =>
 *     {locked: boolean, disableOpenViking: boolean, disableWebTools: boolean},
 *   lock: (id: string) => {locked: boolean, disableOpenViking: boolean, disableWebTools: boolean},
 * }}
 */
export function createPolicies(ctx) {
  /** 当前附着在进程里的会话：id → { agent, state }。 */
  const attached = new Map()
  /** 已持久化的锁定策略：id → { locked: true, disableOpenViking, disableWebTools }。 */
  const persisted = new Map()
  /** 已持久化的受管未锁定草稿：id → { locked: false, disableOpenViking, disableWebTools }。 */
  const drafts = new Map()
  /** 读取失败时只记录并让之后的每次操作抛错（插件本身仍加载，避免静默退化成默认允许）。 */
  let storeError
  let stateDir
  let legacyPath
  let sessionsDir
  let tempCounter = 0

  /** 只解析状态目录，不创建目录、不写任何文件。 */
  function resolveStateDir() {
    let dir
    if (ctx !== null && typeof ctx === 'object' && typeof ctx.get === 'function') {
      try {
        // dsh-app-boot 的 ProfileContext 源码声明了 readonly dir，dsh-cua 等插件也直接读它；
        // inspect 的类型目录未展示该字段，因此这里仍把它作为首选并在缺失时回退。
        dir = ctx.get('profileContext')?.dir
      } catch {
        dir = undefined
      }
    }
    if (typeof dir !== 'string' || dir.trim() === '') {
      // 启动器（dsh/profile-boot.ts）在 profile 模式下会设置 DSH_PROFILE_DIR；只接受绝对路径，
      // 避免相对值把状态写进当前工作目录或其它非 profile 位置。
      const fromEnv = typeof process.env.DSH_PROFILE_DIR === 'string' ? process.env.DSH_PROFILE_DIR.trim() : ''
      if (fromEnv !== '' && path.isAbsolute(fromEnv)) dir = fromEnv
    }
    if (typeof dir !== 'string' || dir.trim() === '') {
      storeError = new Error('无法定位会话策略状态目录：profileContext.dir 与 DSH_PROFILE_DIR 均不可用')
      return
    }
    stateDir = path.join(dir, ...STATE_PARTS)
    legacyPath = path.join(stateDir, LEGACY_STORE_FILE)
    sessionsDir = path.join(stateDir, SESSIONS_DIR)
  }

  function failRead(error, suffix) {
    const wrapped = new Error(`读取会话策略失败（${suffix}）：${errorText(error)}`)
    wrapped.cause = error
    return wrapped
  }

  /** 兼容读取旧版 v1 整表文件；文件不存在是正常空表，任何读取/解析/形状错误都失败关闭。 */
  function readLegacyStore() {
    let text
    try {
      text = fs.readFileSync(legacyPath, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return
      throw failRead(error, legacyPath)
    }
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      throw failRead(error, `${legacyPath} 不是合法 JSON`)
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`会话策略文件格式不合法（${legacyPath}）：根节点必须是对象`)
    }
    if (parsed.version !== LEGACY_STORE_VERSION) {
      throw new Error(`会话策略文件版本不受支持（${legacyPath}）：${String(parsed.version)}`)
    }
    const sessions = parsed.sessions
    if (sessions === null || typeof sessions !== 'object' || Array.isArray(sessions)) {
      throw new Error(`会话策略文件格式不合法（${legacyPath}）：sessions 必须是对象`)
    }
    for (const [id, record] of Object.entries(sessions)) {
      if (typeof id !== 'string' || id.length === 0) {
        throw new Error(`会话策略文件格式不合法（${legacyPath}）：会话 id 必须是非空字符串`)
      }
      const normalized = normalizeStoredRecord(record, `${legacyPath}：${id}`)
      // v1 旧格式只承载已锁定策略；未锁定记录视为损坏。
      if (normalized.locked !== true) {
        throw new Error(`会话策略记录不合法（${legacyPath}：${id}）：只允许持久化已锁定策略`)
      }
      drafts.delete(id)
      persisted.set(id, normalized)
    }
  }

  /** 读取所有每会话单记录文件；后读的记录覆盖旧版合并文件里的同 id 项。 */
  function readSessionRecords() {
    let entries
    try {
      entries = fs.readdirSync(sessionsDir, { withFileTypes: true })
    } catch (error) {
      if (error?.code === 'ENOENT') return
      throw failRead(error, sessionsDir)
    }
    // 原子写的临时文件以 .tmp 结尾，崩溃残留时忽略；只认 .json 记录文件。
    const files = entries.filter((entry) => entry.name.endsWith('.json'))
    files.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
    for (const entry of files) {
      const filePath = path.join(sessionsDir, entry.name)
      if (!entry.isFile()) {
        throw new Error(`会话策略记录不合法（${filePath}）：必须是普通文件`)
      }
      let text
      try {
        text = fs.readFileSync(filePath, 'utf8')
      } catch (error) {
        throw failRead(error, filePath)
      }
      let record
      try {
        record = JSON.parse(text)
      } catch (error) {
        throw failRead(error, `${filePath} 不是合法 JSON`)
      }
      if (record === null || typeof record !== 'object' || Array.isArray(record)) {
        throw new Error(`会话策略记录不合法（${filePath}）：根节点必须是对象`)
      }
      if (record.version !== RECORD_VERSION) {
        throw new Error(`会话策略记录版本不受支持（${filePath}）：${String(record.version)}`)
      }
      if (typeof record.id !== 'string' || record.id.length === 0) {
        throw new Error(`会话策略记录不合法（${filePath}）：id 必须是非空字符串`)
      }
      if (entry.name !== sessionFileName(record.id)) {
        throw new Error(`会话策略记录不合法（${filePath}）：文件名与会话 id 不匹配`)
      }
      const normalized = normalizeStoredRecord(record, `${filePath}：${record.id}`)
      if (normalized.locked) {
        drafts.delete(record.id)
        persisted.set(record.id, normalized)
      } else {
        // v2 未锁定记录必须是显式的受管草稿；缺失标记的未锁定记录视为损坏。
        if (record.managed !== true) {
          throw new Error(`会话策略记录不合法（${filePath}：${record.id}）：未锁定记录必须带 managed:true 标记`)
        }
        persisted.delete(record.id)
        drafts.set(record.id, normalized)
      }
    }
  }

  /** 同步读入落盘策略：旧版合并文件打底，每会话文件覆盖。 */
  function loadStore() {
    readLegacyStore()
    readSessionRecords()
  }

  resolveStateDir()
  if (storeError === undefined) {
    try {
      loadStore()
    } catch (error) {
      storeError = error instanceof Error ? error : new Error(String(error))
    }
  }

  function ensureReadable() {
    if (storeError !== undefined) throw storeError
  }

  /**
   * 只把一条会话记录（受管草稿或锁定策略）原子写入自己的文件：同目录临时文件 →
   * fsync → rename 覆盖。两个策略实例写不同会话落在不同文件，绝不会整表覆盖丢更新。
   * 失败时清理临时文件并抛错，由调用方回滚内存里的 persisted/drafts 表。
   */
  function persistRecord(id, state) {
    ensureReadable()
    try {
      fs.mkdirSync(sessionsDir, { recursive: true, mode: 0o700 })
    } catch (error) {
      throw new Error(`写入会话策略失败：无法创建状态目录（${sessionsDir}）：${errorText(error)}`)
    }
    const fileName = sessionFileName(id)
    const targetPath = path.join(sessionsDir, fileName)
    const payload = JSON.stringify(state.locked === true
      ? {
        version: RECORD_VERSION,
        id,
        locked: true,
        disableOpenViking: state.disableOpenViking,
        disableWebTools: state.disableWebTools,
      }
      : {
        version: RECORD_VERSION,
        id,
        locked: false,
        managed: true,
        disableOpenViking: state.disableOpenViking,
        disableWebTools: state.disableWebTools,
      })
    const tempPath = path.join(sessionsDir, `${fileName}.${process.pid}.${++tempCounter}.tmp`)
    let fd
    try {
      fd = fs.openSync(tempPath, 'wx', 0o600)
      fs.writeFileSync(fd, payload, 'utf8')
      fs.fsyncSync(fd)
      fs.closeSync(fd)
      fd = undefined
      fs.renameSync(tempPath, targetPath)
    } catch (error) {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd)
        } catch {
          // 已经失败：只做尽力清理
        }
      }
      try {
        fs.unlinkSync(tempPath)
      } catch {
        // 临时文件可能尚未创建或已被 rename 消耗
      }
      throw new Error(`写入会话策略失败（${targetPath}）：${errorText(error)}`)
    }
  }

  /** 写入一条锁定记录并落盘（替代同 id 草稿）；失败回滚 persisted/drafts，状态保持一致。 */
  function putPersisted(id, state) {
    const hadPersisted = persisted.has(id)
    const previousPersisted = persisted.get(id)
    const hadDraft = drafts.has(id)
    const previousDraft = drafts.get(id)
    persisted.set(id, state)
    drafts.delete(id)
    try {
      persistRecord(id, state)
    } catch (error) {
      if (hadPersisted) persisted.set(id, previousPersisted)
      else persisted.delete(id)
      if (hadDraft) drafts.set(id, previousDraft)
      throw error
    }
  }

  /** 写入一条受管未锁定草稿并落盘；失败回滚 drafts，使磁盘/内存与对外状态一致。 */
  function putDraft(id, state) {
    const had = drafts.has(id)
    const previous = drafts.get(id)
    drafts.set(id, state)
    try {
      persistRecord(id, state)
    } catch (error) {
      if (had) drafts.set(id, previous)
      else drafts.delete(id)
      throw error
    }
  }

  function remember(agent, state) {
    if ((typeof agent === 'object' && agent !== null) || typeof agent === 'function') {
      agentMemory.set(agent, snapshotOf(state))
    }
  }

  function agentIdOf(agent) {
    if (agent === null || typeof agent !== 'object') {
      throw new TypeError('attach 需要一个 Agent 对象')
    }
    // 宿主/tools 都按 session.id 查会话；Agent.id 只是同名别名，口径以 session.id 优先。
    let sessionId
    try {
      sessionId = agent.session?.id
    } catch {
      sessionId = undefined
    }
    const id = typeof sessionId === 'string' ? sessionId : agent.id
    if (typeof id !== 'string' || id.length === 0) {
      throw new TypeError('attach 的 Agent 缺少合法字符串 id')
    }
    return id
  }

  function headerOf(agent) {
    try {
      const header = agent?.session?.header
      return header !== null && typeof header === 'object' ? header : undefined
    } catch {
      return undefined
    }
  }

  /**
   * 判断会话是否“已开始”。与 DSH session controller 的 isBlank 对齐
   * （turnBoundaryOf：openTurnStartSeq === null && lastTurn === 0），优先用宿主投影；
   * 没有该服务时回退扫描会话日志的 turn/start。
   */
  function isStarted(agent) {
    let boundary
    try {
      const agents = ctx?.get?.('agents')
      if (agents !== undefined && typeof agents.turnBoundaryOf === 'function') {
        boundary = agents.turnBoundaryOf(agent.session)
      }
    } catch {
      // 投影不可用时仍可回退到会话日志；两者都读不到才失败关闭。
      boundary = undefined
    }
    if (boundary !== null && typeof boundary === 'object' && typeof boundary.lastTurn === 'number') {
      return boundary.openTurnStartSeq != null || boundary.lastTurn > 0
    }
    const session = agent?.session
    if (session === null || typeof session !== 'object') return false
    let events
    if (typeof session.snapshotEvents === 'function') events = session.snapshotEvents()
    else if (Array.isArray(session.events)) events = session.events
    else if (typeof session.ownEvents === 'function') events = session.ownEvents()
    else return false
    if (events === null || typeof events !== 'object' || typeof events[Symbol.iterator] !== 'function') return false
    for (const event of events) {
      // turn/start 是宿主判空白的正式边界；消息/工具事件兜底旧日志或精简测试夹具。
      if (event?.type === 'turn/start'
        || event?.type === 'user/message'
        || event?.type === 'assistant/message'
        || event?.type === 'tool/call'
        || event?.type === 'tool/result') return true
    }
    return false
  }

  /**
   * 解析父会话当前的策略开关（只取两个布尔值；子会话自身立即锁定）。
   * 顺序：已附着内存（含未锁定空白选择）→ 已持久化记录 → 热加载时同进程活着的父
   * Agent 的 WeakMap 记忆 → 嵌套父会话链；都找不到时是旧会话，按原行为默认允许。
   */
  function inheritFlagsFrom(parentId) {
    const seen = new Set()
    let current = parentId
    while (typeof current === 'string' && current.length > 0 && !seen.has(current)) {
      seen.add(current)
      const live = attached.get(current)
      if (live !== undefined) return flagsOf(live.state)
      const stored = persisted.get(current)
      if (stored !== undefined) return flagsOf(stored)
      let parentAgent
      try {
        parentAgent = ctx?.get?.('agents')?.get?.(current)
      } catch {
        parentAgent = undefined
      }
      if (parentAgent !== undefined && parentAgent !== null && typeof parentAgent === 'object') {
        const memory = agentMemory.get(parentAgent)
        if (memory !== undefined) return flagsOf(memory)
        const header = headerOf(parentAgent)
        if (DERIVED_ORIGINS.has(header?.origin)
          && typeof header.parentSession === 'string' && header.parentSession.length > 0) {
          current = header.parentSession
          continue
        }
      }
      break
    }
    return { disableOpenViking: false, disableWebTools: false }
  }

  /** 校验并合并一次 set 的入参：只接受两个已知开关，类型必须是布尔值。 */
  function mergeFlags(current, flags) {
    if (flags === null || typeof flags !== 'object' || Array.isArray(flags)) {
      throw new TypeError('flags 必须是包含 disableOpenViking / disableWebTools 布尔值的对象')
    }
    for (const key of Object.keys(flags)) {
      if (!FLAG_KEYS.includes(key)) throw new TypeError(`未知的会话策略字段：${JSON.stringify(key)}`)
      if (typeof flags[key] !== 'boolean') throw new TypeError(`${key} 必须是布尔值`)
    }
    const next = {
      locked: current.locked,
      disableOpenViking: current.disableOpenViking,
      disableWebTools: current.disableWebTools,
    }
    for (const key of FLAG_KEYS) {
      // 只认自有属性，避免原型链上的同名值被当成调用方确认过的选择。
      if (Object.hasOwn(flags, key)) {
        if (typeof flags[key] !== 'boolean') throw new TypeError(`${key} 必须是布尔值`)
        next[key] = flags[key]
      }
    }
    return next
  }

  /**
   * 附着 Agent 并初始化/恢复它的策略。
   * @param {object} agent 宿主 Agent（至少 id/session）。
   * @param {'startup'|'resume'|'clear'|'compact'} source agent/created 的启动来源；热加载传 'resume'。
   */
  function attach(agent, source) {
    ensureReadable()
    const id = agentIdOf(agent)
    if (!START_SOURCES.has(source) && !CONTINUE_SOURCES.has(source)) {
      throw new TypeError(`未知的会话启动来源：${JSON.stringify(source)}`)
    }
    const existing = attached.get(id)
    // 同一 id 已经附着：幂等返回当前快照，绝不清掉用户已选选择。
    if (existing !== undefined) return snapshotOf(existing.state)

    const header = headerOf(agent)
    const isDerived = DERIVED_ORIGINS.has(header?.origin)
      && typeof header.parentSession === 'string'
      && header.parentSession.length > 0
    const memory = agentMemory.get(agent)
    let next

    if (isDerived) {
      // 派生会话从诞生起就固定为继承到的策略（锁定），且不是独立空白页。
      const stored = persisted.get(id)
      if (stored !== undefined) {
        // 同 id 已有持久化记录时优先保留，即使来源是 startup；不得被父策略或默认值覆盖。
        next = { ...stored }
      } else if (memory !== undefined && memory.locked === true) {
        // 落盘记录意外缺失但本进程曾锁定过同一活 Agent：保留并补写。
        next = snapshotOf(memory)
      } else {
        next = { locked: true, ...inheritFlagsFrom(header.parentSession) }
      }
      if (!sameState(persisted.get(id), next)) putPersisted(id, next)
    } else if (START_SOURCES.has(source)) {
      const stored = persisted.get(id)
      const draft = drafts.get(id)
      if (stored !== undefined) {
        // 同一 id 在已有锁定记录时又出现 startup 属于非预期复用：保留旧策略（失败关闭），
        // 不静默清除用户已确认的禁用，也不删除落盘记录。
        next = { ...stored }
      } else if (draft !== undefined) {
        // 同 id 已有受管草稿记录（异常复用等）：保留已确认开关和草稿标记，仍保持未锁定。
        next = { locked: false, ...flagsOf(draft) }
      } else {
        // 全新受管会话：先把草稿标记与默认开关落盘，再认为附着成功；之后即使首发被拒
        // 只留下 turn/start，也能凭此标记识别为受管草稿而不是旧会话。
        next = { locked: false, disableOpenViking: false, disableWebTools: false }
        putDraft(id, next)
      }
    } else {
      const stored = persisted.get(id)
      const draft = drafts.get(id)
      if (stored !== undefined) {
        next = { ...stored }
      } else if (draft !== undefined) {
        // 已登记受管草稿的恢复：保持未锁定并沿用已确认开关，turn/start 不会使它变成
        // 旧会话锁定允许。同一活 Agent 的内存记忆若仍是未锁定草稿，以它为最新选择并补写。
        if (memory !== undefined && memory.locked === true) {
          next = snapshotOf(memory)
          putPersisted(id, next)
        } else {
          next = { locked: false, ...flagsOf(memory !== undefined ? memory : draft) }
          if (!sameState(draft, next)) putDraft(id, next)
        }
      } else if (memory !== undefined) {
        // 未落盘草稿的同一个活 Agent 对象（升级前已附着/热加载）：保留内存选择并补登记草稿。
        if (memory.locked === true) {
          next = snapshotOf(memory)
          putPersisted(id, next)
        } else {
          next = { locked: false, ...flagsOf(memory) }
          putDraft(id, next)
        }
      } else if (isStarted(agent)) {
        // 没有任何受管记录/内存标记的已开始旧会话：保留原行为（两个都允许）并锁定。
        next = { locked: true, disableOpenViking: false, disableWebTools: false }
        putPersisted(id, next)
      } else {
        // 没有标记的旧空白页首次附着：登记为受管草稿（默认未锁定），保留可调。
        next = { locked: false, disableOpenViking: false, disableWebTools: false }
        putDraft(id, next)
      }
    }

    attached.set(id, { agent, state: next })
    remember(agent, next)
    return snapshotOf(next)
  }

  /** 解除当前附着（agent/disposed）。落盘记录保留，之后同 id 可恢复。 */
  function detach(id) {
    if (typeof id !== 'string' || id.length === 0) return
    attached.delete(id)
  }

  function get(id) {
    ensureReadable()
    const entry = attached.get(id)
    if (entry === undefined) throw unknownSession(id)
    return snapshotOf(entry.state)
  }

  /** 更新未锁定会话的开关并原子写回受管草稿。锁定后、未知会话、非法字段、写盘失败都抛错且不生效。 */
  function set(id, flags) {
    ensureReadable()
    const entry = attached.get(id)
    if (entry === undefined) throw unknownSession(id)
    if (entry.state.locked) throw new Error(`session policy is locked: ${String(id)}`)
    const next = mergeFlags(entry.state, flags)
    putDraft(id, next)
    entry.state = next
    remember(entry.agent, next)
    return snapshotOf(next)
  }

  /** 首次发送前调用：先持久化锁定后的策略，成功后才在内存生效；重复调用幂等。 */
  function lock(id) {
    ensureReadable()
    const entry = attached.get(id)
    if (entry === undefined) throw unknownSession(id)
    if (entry.state.locked) return snapshotOf(entry.state)
    const next = {
      locked: true,
      disableOpenViking: entry.state.disableOpenViking,
      disableWebTools: entry.state.disableWebTools,
    }
    putPersisted(id, next)
    entry.state = next
    remember(entry.agent, next)
    return snapshotOf(next)
  }

  return { attach, detach, get, set, lock }
}
