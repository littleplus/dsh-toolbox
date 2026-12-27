import { strictCodec } from './codec.js'
import { MANIFEST as panel } from './panel-service.js'

export const PRIVACY = 'toolboxPrivacy'

// 独立入口仍在时，工具箱无法阻止它自己的自动上传，不能显示已接管。
export function canTakeOver(ctx) {
  try {
    const entries = ctx.get('configEditor')?.entries()
    return Array.isArray(entries) && !entries.some(entry =>
      (entry.options?.name === '@openviking/dsh-memory-plugin' || entry.options?.id === 'openviking-memory-runtime') &&
      entry.disabled !== true && entry.options?.disabled !== true)
  } catch {
    return false
  }
}

function parse(input, write) {
  const { sessionId, disableOpenViking, disableWebTools } = input ?? {}
  if (typeof sessionId !== 'string' || !sessionId.trim()) throw new TypeError('缺少会话 ID')
  if (!write) return { sessionId }
  if (typeof disableOpenViking !== 'boolean' || typeof disableWebTools !== 'boolean') {
    throw new TypeError('两个开关必须均为布尔值')
  }
  return { sessionId, disableOpenViking, disableWebTools }
}

// 同一包只注册一次 Typert 描述符，面板和会话接口分别使用各自的命名空间。
export const MANIFEST = {
  ...panel,
  invocations: [...panel.invocations, ...['get', 'set', 'confirm'].map(method => ({
    id: `${panel.package}#${PRIVACY}/${method}`,
    service: PRIVACY, namespace: PRIVACY, method,
    invocation: { kind: 'direct' },
    parameters: [{
      name: 'payload', wire: 'payload', source: 'json',
      codec: strictCodec(`${panel.package}#Privacy${method[0].toUpperCase()}${method.slice(1)}`, value => parse(value, method === 'set')),
    }],
    result: { mode: 'src-json' },
  }))],
}

export function createPrivacyService(policies, ready, sync, confirmed = new Set()) {
  const service = {
    get(input) {
      const { sessionId } = parse(input, false)
      return { ...policies.get(sessionId), memoryReady: ready() }
    },
    confirm(input) {
      const { sessionId } = parse(input, false)
      const current = service.get(input)
      confirmed.add(sessionId)
      return current
    },
    set(input) {
      const { sessionId, ...flags } = parse(input, true)
      const current = policies.get(sessionId)
      if (current.locked) throw new Error('首次发送后不能修改开关')
      if (flags.disableOpenViking !== current.disableOpenViking && !ready()) {
        throw new Error('工具箱尚未接管 OpenViking')
      }
      policies.set(sessionId, flags)
      sync()
      confirmed.add(sessionId)
      return service.get(input)
    },
  }
  service.typertRemote = Object.freeze({ service, serviceKey: PRIVACY, namespace: PRIVACY })
  return service
}

export function lockOnInput(policies, confirmed, assertProtected) {
  // 锁定条件是“即将进入带消息的推理”，不再按真实用户来源过滤：DSH 0.4 的
  // pre-step 会追加 runtime-context 等合成消息，继续执行就会调用模型，必须在推理前锁定。
  // 只有空消息且不进入推理的步骤才不锁。
  return async ({ agent, signal }, next) => {
    const decision = await next()
    // session/event is an observer: a write error there cannot veto inference.
    // The awaited pre-step must enforce the lock even for synthetic wakeups.
    if (!signal?.aborted && decision.kind === 'enter' && decision.messages.length > 0) {
      if (confirmed && !policies.get(agent.session.id).locked && !confirmed.has(agent.session.id)) {
        return { kind: 'reject' }
      }
      // Verify enforcement before committing a locked policy or admitting the step.
      assertProtected?.(agent)
      policies.lock(agent.session.id)
    }
    return decision
  }
}
