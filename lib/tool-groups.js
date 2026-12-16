/**
 * 工具分组控制器。
 *
 * 真源约定（宿主机制决定，不是实现口味）：
 * 1. `ctx.tools.restrict({ deny })` 只能从 **scoped ctx**（agent 作用域）调用，全局 ctx 会被
 *    宿主拒绝（"would mask every agent"）；限制在 dispose 时解除。
 * 2. 被限制的全局工具会从该 agent 的 schema 里消失——这才是"不注入上下文"；
 *    `tools.guard()` 只能拒绝调用，省不下上下文。
 * 3. `restrict({ deny })` 里的名字**可以先于工具存在**（0.3 起只有 `allow` 才要求名字已被
 *    inherited 提供）；但工具集合变化（MCP 之类后连上来的工具）仍要靠 `tools/change` 再补
 *    一轮，否则认领表算不到新名字。
 * 4. `restrict()` / `undo()` 会**同步**emit `tools/change`，所以监听者必须有重入守卫 +
 *    集合签名去重，否则就是无限递归（宿主里真实踩过的坑）。
 *
 * 因此"按 agent 施加"是唯一可行路径：每个 agent 挂一个微型插件（声明 inject: ['tools']），
 * 由它在自己的作用域里注册限制与入口工具；agent 销毁时这些 effect 随之解绑。
 *
 * 三种状态：
 * - open    完全不参与匹配，不注册任何东西；
 * - close   匹配到的工具在该 agent 里整体隐藏（deny）；
 * - request 匹配到的工具先隐藏，另外注册一个与分组同名的入口工具（描述 = 分组的
 *           description）。模型调用它 ⇒ 解除本组 deny ⇒ 下一 step 的工具列表里出现这组
 *           工具。这个"已展开"状态记在内存里，并在 agent 重建（resume/fork）时从
 *           session 日志的 tool/call 事件重放出来。
 *
 * 可选的按会话策略（构造第三参数 `policies`）：
 * - `policies.get(agent.session.id)` 同步返回 `{ locked, disableOpenViking, disableWebTools }`；
 * - 禁用开关按工具名前缀独立生效（`mcp__openviking__` / `mcp__web_tools__`），不依赖分组配置，
 *   也不受 open 组保护或 request 组展开影响；
 * - 可见性走 `restrict({ deny })`，执行时再由 `tools.guard()` 实时复查一次策略，
 *   这样策略刚保存、尚未 `syncAll()` 的窗口里也无法调用被禁工具；
 * - 读取策略失败（包括未知会话）按全部禁用处理，不默认放行；
 * - guard 或 agent 作用域安装失败时，只要该会话存在隐私禁用限制（或策略读取失败），
 *   挂载就失败关闭（`applyTo` 拒绝），不再以默认允许继续运行；没有隐私限制时保持
 *   普通分组「安装失败只警告」的旧行为。
 */

import { claimNames } from './config.js'

/** 每个 agent 作用域里那个微型插件的名字，只用于诊断。 */
const AGENT_PLUGIN_NAME = 'toolbox:agent'

/** 会话策略禁用的工具名前缀：两个开关彼此独立，且不依赖分组名。 */
export const POLICY_PREFIXES = Object.freeze({
  disableOpenViking: 'mcp__openviking__',
  disableWebTools: 'mcp__web_tools__',
})

/** 策略读取出错时的保守快照：宁可不放行，也不按默认允许。 */
const FAIL_CLOSED_POLICY = Object.freeze({ disableOpenViking: true, disableWebTools: true })

/** 未启用按会话策略时的空快照。 */
const NO_POLICY = Object.freeze({ disableOpenViking: false, disableWebTools: false })

/**
 * 校验并提取策略快照里的工具开关。
 * @param {unknown} snapshot policies.get 的返回值。
 * @returns {{ disableOpenViking: boolean, disableWebTools: boolean }}
 */
function normalizePolicy(snapshot) {
  if (snapshot === null || typeof snapshot !== 'object') {
    throw new Error('会话策略快照为空')
  }
  if (typeof snapshot.disableOpenViking !== 'boolean' || typeof snapshot.disableWebTools !== 'boolean') {
    throw new Error('会话策略快照缺少 disableOpenViking / disableWebTools 布尔字段')
  }
  return {
    disableOpenViking: snapshot.disableOpenViking,
    disableWebTools: snapshot.disableWebTools,
  }
}

/**
 * 工具名是否被该策略快照禁用（纯函数，便于单测与复用）。
 * @param {unknown} name 工具名。
 * @param {{ disableOpenViking?: boolean, disableWebTools?: boolean }} policy 策略快照。
 * @returns {boolean}
 */
export function isPolicyDenied(name, policy) {
  if (typeof name !== 'string' || policy === null || typeof policy !== 'object') return false
  for (const [flag, prefix] of Object.entries(POLICY_PREFIXES)) {
    if (policy[flag] === true && name.startsWith(prefix)) return true
  }
  return false
}

/** 入口工具的固定文本（模型侧）：只描述发生了什么，不含策略。 */
function gatewayResultText(groupId, tools) {
  if (tools.length === 0) return `Group "${groupId}" currently matches no tool.`
  return `Group "${groupId}" is now available (${tools.length} tools): ${tools.join(', ')}.`
}

/**
 * 从 session 日志里还原"哪些 request 组已经展开过"。
 *
 * fork/resume 会重建 agent，内存状态丢失；而模型看到过的工具必须能从日志重建
 * （宿主原则：session log 是唯一真源）。判定条件刻意宽松：只要出现过分组同名工具的
 * 调用就算展开过——比"必须成功返回"更简单，也不会因为一次失败重试把工具又收回去。
 * @param {object} agent 宿主 agent 实例。
 * @param {Iterable<object>} groups 需要还原的 request 分组。
 * @returns {Set<string>} 已展开的分组 id。
 */
function readRevealed(agent, groups) {
  const ids = new Set()
  const wanted = new Set()
  for (const group of groups) if (group.status === 'request') wanted.add(group.id)
  if (wanted.size === 0) return ids
  let events = []
  try {
    events = agent?.session?.snapshotEvents?.() ?? []
  } catch {
    // 读不到日志就当"没展开过"：工具先收起来，模型再调一次入口工具即可。
    return ids
  }
  for (const event of events) {
    if (event?.type !== 'tool/call') continue
    const name = event.data?.name
    if (typeof name === 'string' && wanted.has(name)) ids.add(name)
  }
  return ids
}

/**
 * 一个 agent 此刻应该隐藏的工具名（去重 + 排序）。
 *
 * 判定核心，抽成纯函数以便单测：
 * - 先按**配置顺序**认领（`claimNames`）：一个工具只归第一个匹配它的分组，`open` 组也参与认领；
 * - `close` 组隐藏它认领到的；
 * - `request` 组在"本 agent 已展开"之前隐藏它认领到的，展开之后放出来。
 *
 * 注意 `groups` 必须按配置顺序、且**包含 open 组**——open 组虽然不隐藏任何东西，
 * 但它会认领，这正是"把 open 组放在前面就能保住一组工具不被后面 close"的机制。
 * @param {Iterable<object>} groups 已归一化的分组（顺序即优先级，含 open）。
 * @param {Set<string>} revealed 本 agent 已展开的分组 id。
 * @param {Iterable<string>} names 当前全局工具名。
 * @returns {string[]}
 */
export function hiddenNames(groups, revealed, names) {
  return denyFromClaims(groups, revealed, claimNames(groups, names))
}

/**
 * 由认领表推导隐藏集合。运行时手里已经有认领表（入口工具要用同一份），
 * 所以单独拆出来避免重复计算。
 * @param {Iterable<object>} groups 已归一化的分组（顺序即优先级，含 open）。
 * @param {Set<string>} revealed 本 agent 已展开的分组 id。
 * @param {Map<string, string[]>} claims 认领表。
 * @returns {string[]}
 */
export function denyFromClaims(groups, revealed, claims) {
  const deny = new Set()
  for (const group of groups) {
    if (group.status !== 'close' && group.status !== 'request') continue
    if (group.status === 'request' && revealed.has(group.id)) continue
    for (const name of claims.get(group.id) ?? []) deny.add(name)
  }
  return [...deny].sort()
}

/** 一条可直接读的诊断文本。 */
function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

/** 隐私保护无法完整安装时的失败关闭错误：applyTo 以 rejected Promise 交还调用方阻止继续。 */
class PolicyEnforcementError extends Error {
  constructor(message, cause) {
    super(message, cause === undefined ? undefined : { cause })
    this.name = 'PolicyEnforcementError'
  }
}

/** 当前策略是否要求强制执行至少一项禁用；读取失败时的 fail-closed 快照也让这里为 true。 */
function policyNeedsEnforcement(flags) {
  return flags?.disableOpenViking === true || flags?.disableWebTools === true
}

/**
 * 建一个挂在单个 agent 作用域里的微型插件。
 * @param {ToolGroupController} controller 拥有者。
 * @param {object} agent 宿主 agent 实例。
 * @returns {{ plugin: object, holder: { sync: () => void, assertProtected?: () => true } }}
 */
function createAgentPlugin(controller, agent) {
  // 认领要按完整顺序算（open 组也参与），所以这里存两份：全部分组 + 需要注册入口工具的分组。
  const allGroups = controller.allGroups
  const activeGroups = controller.groups
  const revealed = readRevealed(agent, activeGroups)

  /** 控制器在 `tools/change` 时调这里（插件实例自己**不**订阅该事件，否则会自己触发自己）。 */
  const holder = { sync: () => {}, assertProtected: undefined }

  const plugin = {
    name: AGENT_PLUGIN_NAME,
    inject: ['tools'],
    apply(c) {
      /** 当前生效的 deny 限制的 disposer。 */
      let undoRestriction
      /** 上一次真正施加的 deny 集合签名；undefined 表示当前没有施加。 */
      let appliedSignature
      /** 每个分组的入口工具 disposer。 */
      const gateways = new Map()
      /** 本实例内部的重入守卫：restrict()/undo()/register() 都会同步绕回 sync()。 */
      let inside = false
      let live = true
      /** 最近一次认领结果（group id → 名字）；入口工具列名单和隐藏判定共用同一份。 */
      let claims = new Map()
      /** 上一次已记录的策略读取错误文本，避免每次 sync 重复刷同一条诊断。 */
      let lastPolicyWarning
      /** 最近一次 sync 使用的策略开关与应施加的完整 deny 签名，供推理前同步断言核对。 */
      let lastSyncedPolicy
      let lastExpectedDenySignature

      /**
       * 全局（无作用域）视角下的工具名——限制不会改变这个视角，所以它可以稳定重算。
       *
       * 用 `getAll()` 而**不带** scope：DSH 0.3 起 `tools.schemas()` 已移除（0.2.3-alpha.2
       * 的 tools 根注册表改造），`getAll(scope)` 返回的是"该作用域被限制之后"的视图；只有
       * 省略 scope 才读全局（无作用域）注册项，等价于旧的 `schemas()`。这里刻意不在 agent
       * 作用域里传 agent：限制是 per-agent 的，用它算认领会在施加 deny 后自己缩水，导致
       * 认领表反复震荡。
       */
      const globalNames = () => {
        try {
          return c.tools.getAll().map((tool) => tool.name)
        } catch (error) {
          controller.warn(`读取工具列表失败：${errorText(error)}`)
          return []
        }
      }

      const removeGateway = (groupId) => {
        const dispose = gateways.get(groupId)
        if (dispose === undefined) return
        gateways.delete(groupId)
        if (typeof dispose !== 'function') return
        try {
          dispose()
        } catch (error) {
          controller.warn(`移除入口工具 ${groupId} 失败：${errorText(error)}`)
        }
      }

      /**
       * request 分组各注册一个同名入口工具；名字被占用时不注册（否则会静默遮蔽真工具）。
       *
       * 策略与入口的边界：
       * - rawClaims 是按配置优先级、未经过策略过滤的认领表；
       * - 分组确实认领到了工具、但策略把这些工具全部禁用时，入口本身也不应出现
       *   （之前注册过的要撤掉）；策略恢复允许后下一轮 sync 会重新注册；
       * - 混合分组仍有可用工具 ⇒ 保留入口，工具名单只列允许的那些；
       * - rawClaims 为空表示从未命中任何工具（空组/全被更靠前分组认领），保持原有的入口行为。
       */
      const ensureGateways = (names, rawClaims) => {
        const taken = new Set(names)
        for (const group of activeGroups) {
          if (group.status !== 'request') continue
          const rawOwned = rawClaims.get(group.id) ?? []
          const allowedOwned = claims.get(group.id) ?? []
          if (rawOwned.length > 0 && allowedOwned.length === 0) {
            removeGateway(group.id)
            continue
          }
          if (gateways.has(group.id)) continue
          if (taken.has(group.id)) {
            controller.note(group.id, `工具名 ${group.id} 已被现有工具占用，入口工具未注册`)
            continue
          }
          // 展开是**按 agent** 的：只放开本实例这一份限制，别的 agent 不受影响。
          const onReveal = () => {
            revealed.add(group.id)
            sync()
          }
          // 入口工具只报"本组认领到的"名字：被前面分组抢走的不算它的；策略禁用的也不算。
          // 这里实时读一次策略，避免保存后尚未 syncAll 时入口工具报出已被禁用的名字。
          const ownedHere = () => {
            const { flags } = controller.sessionPolicy(agent)
            return (claims.get(group.id) ?? []).filter((name) => !isPolicyDenied(name, flags))
          }
          try {
            gateways.set(group.id, c.tools.register(createGatewayDefinition(group, ownedHere, onReveal)))
          } catch (error) {
            controller.warn(`注册入口工具 ${group.id} 失败：${errorText(error)}`)
          }
        }
      }

      const applyDeny = (deny) => {
        const signature = deny.join('\u0000')
        if (signature === appliedSignature) return
        if (undoRestriction !== undefined) {
          try {
            undoRestriction()
          } catch (error) {
            controller.warn(`撤销上一轮限制失败：${errorText(error)}`)
          }
          undoRestriction = undefined
          appliedSignature = undefined
        }
        if (deny.length === 0) {
          appliedSignature = ''
          return
        }
        try {
          undoRestriction = c.tools.restrict({ deny })
          appliedSignature = signature
        } catch (error) {
          // 名字可能在这一瞬间消失：留给下一次 tools/change 再试。
          controller.warn(`施加工具限制失败：${errorText(error)}`)
        }
      }

      // 执行时复查策略：工具可见性依赖 restrict，但 guard 是最后一道闸门——
      // 策略刚保存还没 syncAll、模型拿着旧 schema 调用，或工具被直接派发时都能拦住。
      let undoGuard
      let guardInstalled = false
      /** 尝试安装执行时校验；成功返回 undefined，失败返回错误对象，由调用方决定 fail-closed 还是容忍。 */
      const installGuard = () => {
        if (!controller.usesPolicies || guardInstalled) return undefined
        if (typeof c.tools.guard !== 'function') return new Error('宿主 tools.guard 不可用')
        try {
          undoGuard = c.tools.guard((exec) => {
            const name = exec?.name
            if (typeof name !== 'string') return undefined
            // 正常调用里 exec.agent 就是本 agent；若作用域链把 guard 带给子作用域，
            // 就读实际调用方所属会话的策略，而不是挂载时那个 agent 的快照。
            const { flags } = controller.sessionPolicy(exec?.agent ?? agent)
            if (!isPolicyDenied(name, flags)) return undefined
            return `Tool "${name}" is disabled by the session policy.`
          })
          guardInstalled = true
          return undefined
        } catch (error) {
          return error instanceof Error ? error : new Error(String(error))
        }
      }

      if (controller.usesPolicies) {
        const installError = installGuard()
        // 没有任何禁用限制时保持普通分组的旧行为：guard 装不上不影响隐藏/展开。
        // 一旦策略确实要求禁用前缀，缺少执行时校验就是保护降级，必须在挂载阶段失败关闭。
        if (installError !== undefined && policyNeedsEnforcement(controller.sessionPolicy(agent).flags)) {
          throw new PolicyEnforcementError(
            `agent ${agent?.id} 无法安装会话策略执行校验（guard，fail-closed）：${errorText(installError)}`,
            installError,
          )
        }
      }

      const sync = () => {
        if (!live || inside) return
        inside = true
        try {
          const { flags, error } = controller.sessionPolicy(agent)
          if (error !== undefined) {
            const message = errorText(error)
            if (message !== lastPolicyWarning) {
              controller.warn(`读取 agent ${agent?.id} 的会话策略失败，已按全部禁用处理：${message}`)
            }
            lastPolicyWarning = message
          } else {
            lastPolicyWarning = undefined
          }
          // 挂载时没有隐私限制而容忍了 guard 安装失败；之后策略启用时在这里补装，
          // 补装仍失败则先尽量施加可见性 deny，再把失败关闭错误交给 syncAll 上报。
          let enforcementFailure
          if (controller.usesPolicies && policyNeedsEnforcement(flags) && !guardInstalled) {
            const installError = installGuard()
            if (installError !== undefined) {
              enforcementFailure = new PolicyEnforcementError(
                `agent ${agent?.id} 无法安装会话策略执行校验（guard，fail-closed）：${errorText(installError)}`,
                installError,
              )
            }
          }
          const names = globalNames()
          // 策略禁用的名字先过滤掉再认领：入口工具只会报出策略允许的本组工具。
          const allowedNames = names.filter((name) => !isPolicyDenied(name, flags))
          // 未过滤的认领表用于判断 request 分组是否“确实命中了工具但全被策略禁用”，
          // 从而把这种情况与从未命中任何工具的空组区分开。
          const rawClaims = claimNames(allGroups, names)
          // 先认领再注册入口工具：入口工具要报出本组真正占有的名字。
          claims = claimNames(allGroups, allowedNames)
          ensureGateways(names, rawClaims)
          // deny 是「分组规则隐藏」与「策略前缀禁用」的并集：前者可被展开/优先级调整，
          // 后者始终生效，即使 open 组认领了该名字或 request 组已经展开。
          const groupDeny = denyFromClaims(allGroups, revealed, claims)
          const policyDeny = names.filter((name) => isPolicyDenied(name, flags))
          const deny = [...new Set([...groupDeny, ...policyDeny])].sort()
          applyDeny(deny)
          // 即使 applyDeny 内部失败被记成诊断，这里也记录应施加的签名；
          // assertProtected 会把实际 appliedSignature 与它比对，不完整生效就拒绝推理。
          lastSyncedPolicy = { disableOpenViking: flags.disableOpenViking, disableWebTools: flags.disableWebTools }
          lastExpectedDenySignature = deny.join('\u0000')
          if (enforcementFailure !== undefined) throw enforcementFailure
        } finally {
          inside = false
        }
      }

      /**
       * 同步断言本 agent 当前确实受到完整隐私保护：策略要求的 guard 已安装、
       * 最近一次 sync 与当前策略一致、且计算出的完整 deny 已实际生效。
       * 无隐私限制时直接返回 true，不改变普通分组会话的旧行为。
       */
      const assertProtected = () => {
        if (!live) {
          throw new PolicyEnforcementError(`agent ${agent?.id} 的会话策略保护已卸载（fail-closed）`)
        }
        const { flags } = controller.sessionPolicy(agent)
        if (!policyNeedsEnforcement(flags)) return true
        if (!guardInstalled) {
          throw new PolicyEnforcementError(`agent ${agent?.id} 的会话策略执行校验（guard）未安装（fail-closed）`)
        }
        if (lastSyncedPolicy === undefined) {
          throw new PolicyEnforcementError(`agent ${agent?.id} 的会话策略限制尚未同步（fail-closed）`)
        }
        if (lastSyncedPolicy.disableOpenViking !== flags.disableOpenViking
          || lastSyncedPolicy.disableWebTools !== flags.disableWebTools) {
          throw new PolicyEnforcementError(`agent ${agent?.id} 的会话策略已变化但尚未同步限制（fail-closed）`)
        }
        if (lastExpectedDenySignature === undefined || appliedSignature !== lastExpectedDenySignature) {
          throw new PolicyEnforcementError(`agent ${agent?.id} 的会话工具限制未完整生效（fail-closed）`)
        }
        return true
      }

      holder.sync = sync
      holder.assertProtected = assertProtected

      c.effect(() => () => {
        live = false
        holder.sync = () => {}
        if (typeof undoGuard === 'function') {
          try {
            undoGuard()
          } catch (error) {
            controller.warn(`移除会话策略调用校验失败：${errorText(error)}`)
          }
        }
      })

      sync()
    },
  }

  return { plugin, holder }
}

/**
 * 一个 request 分组的入口工具定义。
 *
 * 模型看到的只有 `description`（原样取自配置）——这就是"渐进式披露"的第一层；
 * 调用后本组工具才会出现在工具列表里。
 * @param {object} group 归一化后的分组。
 * @param {() => string[]} ownedNames 本组**认领到的**名字（被前面分组抢走的不算它的）。
 * @param {() => void} onReveal 展开本组（绑定到具体 agent 实例）。
 */
function createGatewayDefinition(group, ownedNames, onReveal) {
  return {
    name: group.id,
    // 原样使用配置里的描述：它同时承担"这组是什么"和"调用它会加载什么"两个职责。
    description: group.description,
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          group: { type: 'string' },
          tools: { type: 'array', items: { type: 'string' } },
        },
        required: ['group', 'tools'],
      },
      render(_args, value) {
        return [{ type: 'text', text: gatewayResultText(value.group, value.tools) }]
      },
    },
    execute() {
      const tools = [...ownedNames()]
      onReveal()
      return { group: group.id, tools }
    },
  }
}

/**
 * 所有 agent 共用的控制器：负责挂载/卸载、事件订阅、对外快照。
 */
export class ToolGroupController {
  /** @type {object} */
  #ctx
  /** @type {Array<object>} 全部已归一化分组，**顺序即优先级**（含 open）。 */
  #all
  /** @type {Array<object>} 需要施加隐藏/注册入口工具的分组（status !== 'open'）。 */
  #groups
  /** @type {{ get: (sessionId: string) => object } | undefined} 可选的按会话策略读取器。 */
  #policies
  /** @type {Map<string, { fiber: object, holder: object }>} */
  #mounted = new Map()
  /** @type {Set<string>} 正在挂载中的 agent id（挂载途中会同步 emit tools/change）。 */
  #mounting = new Set()
  /** `tools/change` 的重入守卫。 */
  #syncing = false
  #disposed = false
  /** @type {string[]} 运行时诊断（面板会显示）。 */
  #warnings = []
  /** @type {Map<string, string>} 分组级运行时提示（面板会显示）。 */
  #notes = new Map()

  /**
   * @param {object} ctx 宿主根上下文。
   * @param {Iterable<object>} groups 已归一化的分组（顺序即优先级）。
   * @param {{ get: (sessionId: string) => object }} [policies] 可选的会话策略读取器；
   *   `get(agent.session.id)` 必须同步返回 `{ locked, disableOpenViking, disableWebTools }`，
   *   未知会话应抛错（控制器会按全部禁用 fail-closed）。
   */
  constructor(ctx, groups, policies) {
    this.#ctx = ctx
    // 顺序即优先级，所以 open 组也要留着：它会认领工具，从而"保护"住它们。
    this.#all = [...groups]
    this.#groups = groups.filter((group) => group.status !== 'open')
    this.#policies = policies
  }

  /** 是否启用了按会话策略；启用后即使没有任何分组也要给 agent 挂载限制。 */
  get usesPolicies() {
    return this.#policies !== undefined && this.#policies !== null
  }

  /**
   * 同步读取并归一化某个 agent 所属会话的工具策略。
   * 读取失败（未知会话、抛错、快照残缺）时返回全部禁用，并把错误原样带回给调用方记录诊断。
   * @param {object} agent 宿主 agent 实例（读取 `agent.session.id`）。
   * @returns {{ flags: { disableOpenViking: boolean, disableWebTools: boolean }, error?: unknown }}
   */
  sessionPolicy(agent) {
    if (!this.usesPolicies) return { flags: NO_POLICY }
    try {
      if (typeof this.#policies.get !== 'function') throw new Error('policies.get 不可用')
      return { flags: normalizePolicy(this.#policies.get(agent?.session?.id)) }
    } catch (error) {
      return { flags: FAIL_CLOSED_POLICY, error }
    }
  }

  /** 需要注册入口工具 / 施加隐藏的分组（open 已过滤）。 */
  get groups() {
    return this.#groups
  }

  /** 全部配置分组，**顺序即优先级**（含 open）。认领判定要用它。 */
  get allGroups() {
    return this.#all
  }

  /** 当前挂着分组逻辑的 agent 数。 */
  get activeCount() {
    return this.#mounted.size
  }

  get warnings() {
    return [...this.#warnings]
  }

  /** 分组级提示：id → 文本。 */
  notes() {
    return new Map(this.#notes)
  }

  warn(message) {
    const line = `[toolbox] ${message}`
    if (this.#warnings.length < 50) this.#warnings.push(line)
    try {
      const logger = this.#ctx.get('logger')
      if (typeof logger?.warn === 'function') {
        logger.warn(line)
        return
      }
    } catch {
      // logger 缺失就退回 console
    }
    try {
      console.warn(line)
    } catch {
      // 极简宿主：放弃这条日志
    }
  }

  note(groupId, message) {
    this.#notes.set(groupId, message)
  }

  /** 给当前已存在的 agent 全部挂上（插件刚激活时补一轮）。 */
  async mountAll() {
    for (const agent of this.listAgents()) await this.applyTo(agent)
  }

  listAgents() {
    try {
      const agents = this.#ctx.get('agents')
      const rows = agents?.list?.()
      return Array.isArray(rows) ? rows : []
    } catch {
      return []
    }
  }

  /** 该 agent 所属会话当前是否存在必须落地的隐私禁用限制；读策略失败时按全部禁用也为 true。 */
  #needsEnforcement(agent) {
    if (!this.usesPolicies) return false
    return policyNeedsEnforcement(this.sessionPolicy(agent).flags)
  }

  /** 清掉一次失败的挂载：停止后续同步，并尽力 dispose 半初始化的 fiber。 */
  #discardFailedMount(id, entry) {
    if (this.#mounted.get(id) === entry) this.#mounted.delete(id)
    entry.holder.sync = () => {}
    try {
      entry.fiber?.dispose?.()
    } catch {
      // 清理失败不覆盖原始安装错误。
    }
  }

  /**
   * 给一个 agent 施加分组逻辑；已挂过（或正在挂）的跳过。
   *
   * 返回值必须被 await（`agent/created` 监听器直接 return 它）：`ctx.plugin()` 本身的 apply
   * 是异步排队的，不等它，新 agent 的**第一次**请求装配就可能抢在限制生效之前，把整组工具
   * 的 schema 注入进去——那就等于没隐藏。
   *
   * 失败策略：
   * - 会话没有任何隐私禁用限制时，保持旧行为：挂载失败只记诊断，不阻止 agent 使用普通分组；
   * - 会话有禁用限制（或策略读取失败）时，作用域/guard 安装失败必须失败关闭：
   *   返回 rejected Promise 并清理半挂载状态，让 `agent/created` 调用方阻止该 agent 按默认允许继续。
   * @returns {Promise<void>|undefined}
   */
  applyTo(agent) {
    // 有策略时即使一个分组都没配，也要挂载：前缀禁用与执行时 guard 不依赖分组。
    if (this.#disposed || (this.#groups.length === 0 && !this.usesPolicies)) return undefined
    const id = typeof agent?.id === 'string' ? agent.id : undefined
    if (id === undefined) {
      if (!this.#needsEnforcement(agent)) return undefined
      const failure = new PolicyEnforcementError(
        '无法安装会话策略保护（fail-closed）：agent 缺少合法的字符串 id',
      )
      this.warn(failure.message)
      return Promise.reject(failure)
    }
    if (this.#mounted.has(id) || this.#mounting.has(id)) return undefined
    const scope = agent.ctx
    if (scope === undefined || typeof scope.plugin !== 'function') {
      // 普通分组原本就跳过没有作用域的 agent；但隐私限制生效时跳过等于按默认允许放行。
      if (!this.#needsEnforcement(agent)) return undefined
      const failure = new PolicyEnforcementError(
        `无法为 agent ${id} 安装会话策略保护（fail-closed）：缺少可用的作用域（agent.ctx.plugin）`,
      )
      this.warn(failure.message)
      return Promise.reject(failure)
    }
    this.#mounting.add(id)
    let fiber
    let holder
    try {
      const created = createAgentPlugin(this, agent)
      holder = created.holder
      // `ctx.plugin()` 返回的 fiber 是 thenable：await 到 apply 真正跑完（而不是被 dispose）为止。
      fiber = scope.plugin(created.plugin)
    } catch (error) {
      this.#mounting.delete(id)
      if (error instanceof PolicyEnforcementError || this.#needsEnforcement(agent)) {
        const failure = error instanceof PolicyEnforcementError
          ? error
          : new PolicyEnforcementError(
            `挂载 agent ${id} 的会话策略保护失败（fail-closed）：${errorText(error)}`,
            error,
          )
        this.warn(failure.message)
        return Promise.reject(failure)
      }
      // 旧行为：普通分组挂载失败只记诊断，不影响其它 agent。
      this.warn(`挂载 agent ${id} 失败：${errorText(error)}`)
      return undefined
    }
    // DSH 0.3 的 ctx.plugin() 契约是返回可 await 的 fiber（thenable）。返回非 thenable 时
    // 无法确认安装是否真正生效；隐私限制生效时不能把它当作成功。
    const isThenable = fiber !== null
      && (typeof fiber === 'object' || typeof fiber === 'function')
      && typeof fiber.then === 'function'
    if (!isThenable && this.#needsEnforcement(agent)) {
      this.#mounting.delete(id)
      holder.sync = () => {}
      const failure = new PolicyEnforcementError(
        `挂载 agent ${id} 的会话策略保护失败（fail-closed）：scope.plugin 未返回可等待的 fiber`,
      )
      this.warn(failure.message)
      return Promise.reject(failure)
    }
    const entry = { fiber, holder }
    this.#mounted.set(id, entry)
    return Promise.resolve(fiber)
      .then(() => undefined)
      .catch((error) => {
        this.#discardFailedMount(id, entry)
        if (error instanceof PolicyEnforcementError || this.#needsEnforcement(agent)) {
          const failure = error instanceof PolicyEnforcementError
            ? error
            : new PolicyEnforcementError(
              `挂载 agent ${id} 的会话策略保护失败（fail-closed）：${errorText(error)}`,
              error,
            )
          this.warn(failure.message)
          throw failure
        }
        // 旧行为：普通分组挂载失败只记诊断，不阻止 agent 创建。
        this.warn(`挂载 agent ${id} 失败：${errorText(error)}`)
        return undefined
      })
      .finally(() => {
        this.#mounting.delete(id)
      })
  }

  /**
   * 对每个已挂载的 agent 补一轮（工具集合变了以后调用）。
   * 隐私保护补装失败（PolicyEnforcementError）不能被吞掉：记录后继续同步其它 agent，
   * 最后把首个失败关闭错误抛给调用方（例如隐私开关保存接口），避免界面误以为已保存生效。
   */
  syncAll() {
    if (this.#disposed || this.#syncing) return
    this.#syncing = true
    let enforcementFailure
    try {
      for (const entry of [...this.#mounted.values()]) {
        try {
          entry.holder.sync()
        } catch (error) {
          if (error instanceof PolicyEnforcementError) {
            this.warn(error.message)
            if (enforcementFailure === undefined) enforcementFailure = error
            continue
          }
          this.warn(`重新施加工具分组失败：${errorText(error)}`)
        }
      }
    } finally {
      this.#syncing = false
    }
    if (enforcementFailure !== undefined) throw enforcementFailure
  }

  /**
   * Host 在推理前调用的同步保护断言。
   *
   * - 当前会话没有隐私禁用限制（旧构造无策略，或两个开关都 false）：返回 true，
   *   不改变普通分组行为，也不要求 guard/作用域必须挂载成功；
   * - 有任一禁用限制（或策略读取失败按全部禁用）：必须已挂载且仍存活、guard 已安装、
   *   最近一次 sync 与当前策略一致且完整 deny 已实际生效，否则抛出 PolicyEnforcementError。
   *   这样之前 applyTo 失败（scope/guard 安装失败）、延迟补装 guard 失败、策略刚改还没同步，
   *   都会在推理前被拦截，而不是按默认允许继续。
   * @param {object} agent 宿主 agent 实例。
   * @returns {true}
   */
  assertProtected(agent) {
    if (!this.#needsEnforcement(agent)) return true
    if (this.#disposed) {
      throw new PolicyEnforcementError('工具箱已卸载，会话策略保护不可用（fail-closed）')
    }
    const id = typeof agent?.id === 'string' ? agent.id : undefined
    if (id === undefined) {
      throw new PolicyEnforcementError('无法确认会话策略保护：agent 缺少合法的字符串 id（fail-closed）')
    }
    const entry = this.#mounted.get(id)
    if (entry === undefined) {
      throw new PolicyEnforcementError(`agent ${id} 的会话策略保护未挂载（fail-closed）`)
    }
    if (typeof entry.holder.assertProtected !== 'function') {
      throw new PolicyEnforcementError(`agent ${id} 的会话策略保护未就绪（fail-closed）`)
    }
    return entry.holder.assertProtected()
  }

  /** agent 销毁后清账（限制本身随 agent 作用域解绑）。 */
  release(id) {
    this.#mounted.delete(id)
  }

  dispose() {
    this.#disposed = true
    for (const [id, entry] of [...this.#mounted.entries()]) {
      this.#mounted.delete(id)
      try {
        entry.fiber?.dispose?.()
      } catch (error) {
        this.warn(`卸载 agent ${id} 的分组逻辑失败：${errorText(error)}`)
      }
    }
  }
}
