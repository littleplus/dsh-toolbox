// 会话策略存储测试：只使用临时“profile 目录”，绝不读写真实 profile。
//
// 覆盖：
// - 四种开关组合：新建默认未锁、草稿写回已确认选择、首次发送 lock 后固定、恢复沿用且拒绝修改；
// - 受管草稿标记（locked:false, managed:true）：冷恢复/热加载保留已确认禁用且保持未锁定，
//   即使日志已有被拒首发的 turn/start 也不误判为旧会话；只有无标记旧会话才锁定允许；
// - 子智能体：继承父策略并锁定，可跨恢复沿用，嵌套与父记录缺失时也有确定结果；
// - 未知/已卸载会话拒绝；写盘失败不提前生效应有的内存/草稿状态，修好后可重试；
// - 每会话原子单文件避免两个实例写不同 id 丢更新；只读兼容旧版 v1 合并文件。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createPolicies } from '../lib/session-policy.js'

const tempRoots = []

/** 每个用例一个全新的临时 profile 根目录，结束后统一清理。 */
function tempProfile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-toolbox-policy-'))
  tempRoots.push(dir)
  return dir
}

/** 旧版 v1 合并策略文件路径（只读兼容与损坏夹具用）。 */
function stateFile(root) {
  return path.join(root, 'state', 'toolbox', 'session-policies.json')
}

/** 新布局的每会话原子记录目录。 */
function sessionsDir(root) {
  return path.join(root, 'state', 'toolbox', 'sessions')
}

/** 某会话的 v2 单记录文件路径（仅用于断言落盘与故障注入）。 */
function sessionFile(root, id) {
  const name = `${createHash('sha256').update(id, 'utf8').digest('hex')}.json`
  return path.join(sessionsDir(root), name)
}

function makeCtx(root, options = {}) {
  return {
    get(key) {
      if (key === 'profileContext') {
        return { name: 'test', dir: root, patchPath: path.join(root, 'cordis.patch.yml') }
      }
      if (key === 'agents' && options.liveAgents !== undefined) {
        return {
          get: (id) => options.liveAgents.get(id),
          list: () => [...options.liveAgents.values()],
        }
      }
      if (key === 'agents' && options.turnBoundaryOf !== undefined) {
        return { turnBoundaryOf: options.turnBoundaryOf }
      }
      return undefined
    },
  }
}

/** 造一个贴近宿主形状的 Agent；snapshotEvents 默认给出 turn/start 以表示会话已开始。 */
function makeAgent(id, options = {}) {
  const header = {
    version: 4,
    id,
    createdAt: 1,
    cwd: '/secret/workspace',
    isSeeded: false,
    ...options.header,
  }
  const events = options.events ?? (options.started ? [{ type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } }] : [])
  return {
    id,
    session: {
      id,
      header,
      snapshotEvents: () => events,
      deriveMessages: () => [],
      ...options.session,
    },
    ctx: {},
  }
}

function makeSubagent(id, parentSession, parentDepth = 0) {
  return makeAgent(id, {
    header: {
      origin: 'subagent',
      parentSession,
      delegationDepth: parentDepth + 1,
    },
  })
}

/** rewind / side 一类带父会话的派生会话：只有 origin + parentSession，不是新空白页。 */
function makeDerived(id, origin, parentSession) {
  return makeAgent(id, { header: { origin, parentSession } })
}

const defaults = { locked: false, disableOpenViking: false, disableWebTools: false }
const lockedDefaults = { locked: true, disableOpenViking: false, disableWebTools: false }

try {
  // ── 1. 四种组合：新建 → 内存保存 → 首发锁定落盘 → 冷恢复沿用且不可改 ─────────────
  {
    const combos = [
      [false, false],
      [true, false],
      [false, true],
      [true, true],
    ]
    combos.forEach(([disableOpenViking, disableWebTools], index) => {
      const root = tempProfile()
      const ctx = makeCtx(root)
      const id = `combo-${index}`
      const policies = createPolicies(ctx)
      const recordFile = sessionFile(root, id)

      // 新会话默认两个都不禁用、未锁定；快照必须是独立副本。
      const initial = policies.attach(makeAgent(id), 'startup')
      assert.deepEqual(initial, defaults)
      initial.locked = true
      initial.disableWebTools = true
      assert.deepEqual(policies.get(id), defaults)
      // 附着即持久化受管草稿标记（未锁定 + 默认开关）。
      assert.deepEqual(JSON.parse(fs.readFileSync(recordFile, 'utf8')), {
        version: 2,
        id,
        locked: false,
        managed: true,
        disableOpenViking: false,
        disableWebTools: false,
      })

      // 空白阶段保存原子写回受管草稿，仍保持未锁定。
      assert.deepEqual(policies.set(id, { disableOpenViking, disableWebTools }), {
        locked: false,
        disableOpenViking,
        disableWebTools,
      })
      assert.deepEqual(JSON.parse(fs.readFileSync(recordFile, 'utf8')), {
        version: 2,
        id,
        locked: false,
        managed: true,
        disableOpenViking,
        disableWebTools,
      })
      assert.equal(fs.existsSync(stateFile(root)), false, '新版本不生成 v1 整表文件')
      assert.deepEqual(policies.get(id), { locked: false, disableOpenViking, disableWebTools })

      // 首发锁定把同一文件替换为已锁定策略；记录只含会话 id 与策略，不含会话内容/工作目录。
      assert.deepEqual(policies.lock(id), { locked: true, disableOpenViking, disableWebTools })
      assert.equal(fs.existsSync(recordFile), true)
      assert.equal(fs.existsSync(stateFile(root)), false, '新写入不再生成易丢更新的 v1 整表文件')
      const raw = fs.readFileSync(recordFile, 'utf8')
      assert.equal(raw.includes('secret'), false)
      assert.equal(raw.includes('turn/start'), false)
      assert.deepEqual(JSON.parse(raw), {
        version: 2,
        id,
        locked: true,
        disableOpenViking,
        disableWebTools,
      })

      // 锁定后拒绝修改；锁本身可重复调用。
      assert.throws(
        () => policies.set(id, { disableOpenViking: !disableOpenViking, disableWebTools }),
        /locked/,
      )
      assert.deepEqual(policies.lock(id), { locked: true, disableOpenViking, disableWebTools })
      assert.deepEqual(policies.get(id), { locked: true, disableOpenViking, disableWebTools })

      // 冷恢复：新策略实例 + 新 Agent 对象，同 id；沿用锁定前的选择且保持锁定。
      const restored = createPolicies(makeCtx(root))
      assert.deepEqual(restored.attach(makeAgent(id), 'resume'), {
        locked: true,
        disableOpenViking,
        disableWebTools,
      })
      assert.throws(() => restored.set(id, { disableOpenViking: false, disableWebTools: false }), /locked/)
      assert.deepEqual(restored.get(id), { locked: true, disableOpenViking, disableWebTools })
    })
  }

  // ── 2. set 的字段校验与部分更新 ───────────────────────────────────────────────
  {
    const root = tempProfile()
    const policies = createPolicies(makeCtx(root))
    const id = 'validate'
    policies.attach(makeAgent(id), 'startup')
    assert.deepEqual(policies.set(id, { disableOpenViking: true }), {
      locked: false,
      disableOpenViking: true,
      disableWebTools: false,
    })
    assert.deepEqual(policies.set(id, { disableWebTools: true }), {
      locked: false,
      disableOpenViking: true,
      disableWebTools: true,
    })
    for (const bad of [
      null,
      undefined,
      [],
      { disableOpenViking: 'true' },
      { disableWebTools: 1 },
      { locked: true },
      { disableOpenViking: true, extra: true },
    ]) {
      assert.throws(() => policies.set(id, bad))
    }
    assert.deepEqual(policies.get(id), { locked: false, disableOpenViking: true, disableWebTools: true })
    assert.deepEqual(JSON.parse(fs.readFileSync(sessionFile(root, id), 'utf8')), {
      version: 2,
      id,
      locked: false,
      managed: true,
      disableOpenViking: true,
      disableWebTools: true,
    })
  }

  // ── 3. 未附着/未知会话拒绝；detach 之后不再可读可写 ───────────────────────────────
  {
    const root = tempProfile()
    const policies = createPolicies(makeCtx(root))
    for (const call of [
      () => policies.get('ghost'),
      () => policies.set('ghost', { disableOpenViking: true }),
      () => policies.lock('ghost'),
    ]) {
      assert.throws(call, /unknown session/)
    }
    assert.throws(() => policies.attach({}, 'startup'))
    assert.throws(() => policies.attach({ id: '' }, 'startup'))
    assert.throws(() => policies.attach(makeAgent('bad-source'), 'mystery'))

    const id = 'attached'
    policies.attach(makeAgent(id), 'startup')
    policies.set(id, { disableWebTools: true })
    // 同一 live Agent 重复 attach（resume）不清掉内存选择。
    assert.deepEqual(policies.attach(makeAgent(id), 'resume'), {
      locked: false,
      disableOpenViking: false,
      disableWebTools: true,
    })

    policies.detach(id)
    assert.throws(() => policies.get(id), /unknown session/)
    assert.throws(() => policies.set(id, { disableOpenViking: true }), /unknown session/)
    assert.throws(() => policies.lock(id), /unknown session/)
    policies.detach(id) // 幂等
    policies.detach('never-attached') // 未知 id 也不抛

    // 重新附着（同策略实例、新 Agent 对象）时，受管草稿保留已确认选择且仍未锁定。
    assert.deepEqual(policies.attach(makeAgent(id), 'resume'), {
      locked: false,
      disableOpenViking: false,
      disableWebTools: true,
    })

    // 会话键以 session.id 为准（宿主/tools 的查找口径），而不是 Agent.id 别名。
    const keyed = createPolicies(makeCtx(tempProfile()))
    const aliasAgent = {
      id: 'agent-alias',
      session: { id: 'session-key', header: {}, snapshotEvents: () => [] },
    }
    keyed.attach(aliasAgent, 'startup')
    assert.deepEqual(keyed.get('session-key'), defaults)
    assert.throws(() => keyed.get('agent-alias'), /unknown session/)
    assert.deepEqual(keyed.set('session-key', { disableOpenViking: true }), {
      locked: false,
      disableOpenViking: true,
      disableWebTools: false,
    })
    keyed.detach('session-key')
    assert.throws(() => keyed.get('session-key'), /unknown session/)
  }

  // ── 4. 未锁定受管草稿：热加载/冷恢复保留已确认选择且保持未锁定，锁定后不可改 ────────
  {
    const root = tempProfile()
    const ctx = makeCtx(root)
    const id = 'live-blank'
    const liveAgent = makeAgent(id)
    const first = createPolicies(ctx)
    first.attach(liveAgent, 'startup')
    first.set(id, { disableOpenViking: true, disableWebTools: true })
    assert.deepEqual(JSON.parse(fs.readFileSync(sessionFile(root, id), 'utf8')), {
      version: 2,
      id,
      locked: false,
      managed: true,
      disableOpenViking: true,
      disableWebTools: true,
    })

    // live 同 ID 再 attach：保留用户已选。
    assert.deepEqual(first.attach(liveAgent, 'resume'), {
      locked: false,
      disableOpenViking: true,
      disableWebTools: true,
    })

    // 模拟插件热加载：新策略实例，同一个活着的 Agent 对象，传入 resume。
    const reloaded = createPolicies(ctx)
    assert.deepEqual(reloaded.attach(liveAgent, 'resume'), {
      locked: false,
      disableOpenViking: true,
      disableWebTools: true,
    })
    // 同一 live Agent 的记忆与草稿一致；草稿仍未锁定。
    assert.deepEqual(JSON.parse(fs.readFileSync(sessionFile(root, id), 'utf8')), {
      version: 2,
      id,
      locked: false,
      managed: true,
      disableOpenViking: true,
      disableWebTools: true,
    })
    // 热加载后仍可继续修改并锁定。
    assert.deepEqual(reloaded.set(id, { disableOpenViking: true, disableWebTools: false }), {
      locked: false,
      disableOpenViking: true,
      disableWebTools: false,
    })

    // 冷恢复：新 Agent 对象（无进程内记忆），仍从未锁定草稿恢复已确认禁用，不重置为允许。
    const cold = createPolicies(ctx)
    assert.deepEqual(cold.attach(makeAgent(id), 'resume'), {
      locked: false,
      disableOpenViking: true,
      disableWebTools: false,
    })

    // 锁定后热加载/冷恢复都以落盘为准。
    assert.deepEqual(reloaded.lock(id), { locked: true, disableOpenViking: true, disableWebTools: false })
    const afterLock = createPolicies(ctx)
    assert.deepEqual(afterLock.attach(makeAgent(id), 'resume'), {
      locked: true,
      disableOpenViking: true,
      disableWebTools: false,
    })
  }

  // ── 5. 旧会话：已开始的保留原行为并锁定；未开始的空白仍可设置 ─────────────────────
  {
    // 优先用宿主边界判断（与 DSH session controller 的 isBlank 一致）。
    const root = tempProfile()
    const ctx = makeCtx(root, {
      turnBoundaryOf(session) {
        if (session.id === 'old-started') {
          return { openTurnStartSeq: null, lastTurn: 1, lastStepStartSeq: null, lastStepBoundary: null }
        }
        return { openTurnStartSeq: null, lastTurn: 0, lastStepStartSeq: null, lastStepBoundary: null }
      },
    })
    const policies = createPolicies(ctx)
    // snapshotEvents 故意为空，证明用了 turnBoundaryOf。
    const oldStarted = policies.attach(makeAgent('old-started', { events: [] }), 'resume')
    assert.deepEqual(oldStarted, lockedDefaults)
    assert.throws(() => policies.set('old-started', { disableOpenViking: true }), /locked/)
    // 旧会话默认行为也被持久化，恢复后仍锁定为原行为。
    const restored = createPolicies(makeCtx(root))
    assert.deepEqual(restored.attach(makeAgent('old-started'), 'resume'), lockedDefaults)

    const oldBlank = policies.attach(makeAgent('old-blank'), 'resume')
    assert.deepEqual(oldBlank, defaults)
    assert.deepEqual(policies.set('old-blank', { disableOpenViking: true }), {
      locked: false,
      disableOpenViking: true,
      disableWebTools: false,
    })

    // 没有 agents 服务时回退扫描 turn/start。
    const fallback = createPolicies(makeCtx(tempProfile()))
    assert.deepEqual(fallback.attach(makeAgent('fallback-started', { started: true }), 'resume'), lockedDefaults)
    assert.deepEqual(fallback.attach(makeAgent('fallback-blank', { events: [] }), 'resume'), defaults)
  }

  // ── 5b. 受管草稿标记：首发被拒只留下 turn/start 时，冷恢复不得误判为旧会话允许 ────
  {
    const root = tempProfile()
    const ctx = makeCtx(root)
    const p = createPolicies(ctx)
    const id = 'managed-draft'
    assert.deepEqual(p.attach(makeAgent(id), 'startup'), defaults)
    // 新建即持久化受管草稿标记（未锁定），set 更新已确认的草稿开关。
    assert.deepEqual(JSON.parse(fs.readFileSync(sessionFile(root, id), 'utf8')), {
      version: 2,
      id,
      locked: false,
      managed: true,
      disableOpenViking: false,
      disableWebTools: false,
    })
    assert.deepEqual(p.set(id, { disableOpenViking: true, disableWebTools: false }), {
      locked: false,
      disableOpenViking: true,
      disableWebTools: false,
    })
    assert.deepEqual(JSON.parse(fs.readFileSync(sessionFile(root, id), 'utf8')), {
      version: 2,
      id,
      locked: false,
      managed: true,
      disableOpenViking: true,
      disableWebTools: false,
    })

    // 模拟首发已写 turn/start 但 pre-step 被拒/未确认锁定（没有任何 locked:true 记录）。
    const cold = createPolicies(makeCtx(root))
    assert.deepEqual(cold.attach(makeAgent(id, { started: true }), 'resume'), {
      locked: false,
      disableOpenViking: true,
      disableWebTools: false,
    })
    // 草稿仍可改并写回，不因 turn/start 被自动锁定为默认允许。
    assert.deepEqual(cold.set(id, { disableWebTools: true }), {
      locked: false,
      disableOpenViking: true,
      disableWebTools: true,
    })
    // 下一次成功发送锁定后才固定。
    assert.deepEqual(cold.lock(id), { locked: true, disableOpenViking: true, disableWebTools: true })
    assert.deepEqual(createPolicies(makeCtx(root)).attach(makeAgent(id), 'resume'), {
      locked: true,
      disableOpenViking: true,
      disableWebTools: true,
    })

    // 未改过开关的受管草稿（默认 false/false）同样不能变成 locked 的旧会话允许。
    const root2 = tempProfile()
    const p2 = createPolicies(makeCtx(root2))
    p2.attach(makeAgent('managed-default-draft'), 'startup')
    assert.deepEqual(
      createPolicies(makeCtx(root2)).attach(makeAgent('managed-default-draft', { started: true }), 'resume'),
      defaults,
    )

    // 仍是空白（无 turn/start）的受管草稿冷恢复也保留已确认的禁用草稿且保持未锁定。
    const rootBlank = tempProfile()
    const pBlank = createPolicies(makeCtx(rootBlank))
    pBlank.attach(makeAgent('managed-blank'), 'startup')
    pBlank.set('managed-blank', { disableOpenViking: false, disableWebTools: true })
    assert.deepEqual(createPolicies(makeCtx(rootBlank)).attach(makeAgent('managed-blank'), 'resume'), {
      locked: false,
      disableOpenViking: false,
      disableWebTools: true,
    })

    // 旧会话没有任何标记（只有 turn/start）：必须继续按原行为锁定为两个都允许。
    const root3 = tempProfile()
    const legacy = createPolicies(makeCtx(root3))
    assert.deepEqual(legacy.attach(makeAgent('old-started', { started: true }), 'resume'), lockedDefaults)
    // 旧空白会话首次被本插件 attach 后才登记为受管草稿，仍是未锁定默认值。
    assert.deepEqual(legacy.attach(makeAgent('old-blank'), 'resume'), defaults)
    assert.deepEqual(JSON.parse(fs.readFileSync(sessionFile(root3, 'old-blank'), 'utf8')), {
      version: 2,
      id: 'old-blank',
      locked: false,
      managed: true,
      disableOpenViking: false,
      disableWebTools: false,
    })
  }

  // ── 6. 子智能体：继承父策略并锁定，恢复时沿用（含嵌套与无自身记录） ─────────────────
  {
    const root = tempProfile()
    const ctx = makeCtx(root)
    const policies = createPolicies(ctx)
    policies.attach(makeAgent('parent'), 'startup')
    policies.set('parent', { disableOpenViking: true, disableWebTools: false })
    policies.lock('parent')

    const child = policies.attach(makeSubagent('child', 'parent'), 'startup')
    assert.deepEqual(child, { locked: true, disableOpenViking: true, disableWebTools: false })
    assert.throws(() => policies.set('child', { disableOpenViking: false }), /locked/)

    // 嵌套子智能体继承直接父会话（自身已有持久化记录）的策略。
    const grandchild = policies.attach(makeSubagent('grandchild', 'child', 1), 'startup')
    assert.deepEqual(grandchild, { locked: true, disableOpenViking: true, disableWebTools: false })

    // 冷恢复子会话：即使父会话不在内存里，也从子会话自己的持久化记录恢复。
    const restored = createPolicies(makeCtx(root))
    assert.deepEqual(restored.attach(makeSubagent('child', 'parent'), 'resume'), {
      locked: true,
      disableOpenViking: true,
      disableWebTools: false,
    })
    assert.throws(() => restored.set('child', { disableOpenViking: false }), /locked/)

    // 子会话没有自己的记录（旧子会话/崩溃窗口）：从父会话的持久化记录继承，不泄漏默认允许。
    const root2 = tempProfile()
    const ctx2 = makeCtx(root2)
    const p2 = createPolicies(ctx2)
    p2.attach(makeAgent('p'), 'startup')
    p2.set('p', { disableOpenViking: true, disableWebTools: true })
    p2.lock('p')
    // 新实例只认识父会话的落盘记录，不认识子会话。
    const p2b = createPolicies(ctx2)
    assert.deepEqual(p2b.attach(makeSubagent('legacy-child', 'p'), 'resume'), {
      locked: true,
      disableOpenViking: true,
      disableWebTools: true,
    })
    // 继承结果已持久化，之后父会话记录不存在时也能独立恢复。
    assert.deepEqual(createPolicies(ctx2).attach(makeSubagent('legacy-child', 'p'), 'resume'), {
      locked: true,
      disableOpenViking: true,
      disableWebTools: true,
    })

    // 父会话尚未锁定（仅在内存里勾选）：子会话在初始化前仍继承当前选择并立即锁定。
    const root3 = tempProfile()
    const ctx3 = makeCtx(root3)
    const p3 = createPolicies(ctx3)
    p3.attach(makeAgent('blank-parent'), 'startup')
    p3.set('blank-parent', { disableOpenViking: false, disableWebTools: true })
    assert.deepEqual(p3.attach(makeSubagent('child-of-blank', 'blank-parent'), 'startup'), {
      locked: true,
      disableOpenViking: false,
      disableWebTools: true,
    })
    // 父会话自身仍是未锁定空白，不受子会话锁影响。
    assert.deepEqual(p3.get('blank-parent'), {
      locked: false,
      disableOpenViking: false,
      disableWebTools: true,
    })

    // 父会话是热加载前活着的空白 Agent（选择只在内存 WeakMap 中）：按 live 父会话继承。
    const liveParent = makeAgent('live-parent')
    const p4a = createPolicies(ctx3)
    p4a.attach(liveParent, 'startup')
    p4a.set('live-parent', { disableOpenViking: true, disableWebTools: false })
    const liveMap = new Map([['live-parent', liveParent]])
    const p4b = createPolicies(makeCtx(root3, { liveAgents: liveMap }))
    assert.deepEqual(p4b.attach(makeSubagent('child-of-live', 'live-parent'), 'startup'), {
      locked: true,
      disableOpenViking: true,
      disableWebTools: false,
    })

    // 父会话完全没有记录（旧会话+旧子会话）：沿用原行为默认允许并锁定。
    const root4 = tempProfile()
    const p5 = createPolicies(makeCtx(root4))
    assert.deepEqual(p5.attach(makeSubagent('orphan', 'missing-parent'), 'resume'), lockedDefaults)
  }

  // ── 6b. rewind/side 派生会话：带 parentSession 时同样继承父策略并锁定，不当作新空白 ──
  {
    const root = tempProfile()
    const ctx = makeCtx(root)
    const policies = createPolicies(ctx)
    policies.attach(makeAgent('parent'), 'startup')
    policies.set('parent', { disableOpenViking: true, disableWebTools: false })
    policies.lock('parent')

    for (const origin of ['rewind', 'side']) {
      const id = `derived-${origin}`
      assert.deepEqual(policies.attach(makeDerived(id, origin, 'parent'), 'startup'), {
        locked: true,
        disableOpenViking: true,
        disableWebTools: false,
      })
      assert.throws(() => policies.set(id, { disableOpenViking: false, disableWebTools: false }), /locked/)
    }

    // 冷恢复：两种派生来源都从各自的持久化记录沿用，保持锁定。
    const restored = createPolicies(makeCtx(root))
    for (const origin of ['rewind', 'side']) {
      const id = `derived-${origin}`
      assert.deepEqual(restored.attach(makeDerived(id, origin, 'parent'), 'resume'), {
        locked: true,
        disableOpenViking: true,
        disableWebTools: false,
      })
      assert.throws(() => restored.set(id, { disableOpenViking: false }), /locked/)
    }

    // 父会话仅有内存里的未锁定选择时也先继承，但派生会话立即锁定；父会话自身不受影响。
    const root2 = tempProfile()
    const p2 = createPolicies(makeCtx(root2))
    p2.attach(makeAgent('blank-parent'), 'startup')
    p2.set('blank-parent', { disableOpenViking: false, disableWebTools: true })
    assert.deepEqual(p2.attach(makeDerived('side-of-blank', 'side', 'blank-parent'), 'startup'), {
      locked: true,
      disableOpenViking: false,
      disableWebTools: true,
    })
    assert.deepEqual(p2.get('blank-parent'), {
      locked: false,
      disableOpenViking: false,
      disableWebTools: true,
    })

    // 派生会话自己没有记录（旧会话/崩溃窗口）：从父会话的持久化记录继承，不自动启用上传。
    const root3 = tempProfile()
    const ctx3 = makeCtx(root3)
    const p3 = createPolicies(ctx3)
    p3.attach(makeAgent('p'), 'startup')
    p3.set('p', { disableOpenViking: true, disableWebTools: true })
    p3.lock('p')
    const p3fresh = createPolicies(ctx3)
    assert.deepEqual(p3fresh.attach(makeDerived('rewind-no-record', 'rewind', 'p'), 'resume'), {
      locked: true,
      disableOpenViking: true,
      disableWebTools: true,
    })
    assert.deepEqual(p3fresh.attach(makeDerived('side-no-record', 'side', 'p'), 'resume'), {
      locked: true,
      disableOpenViking: true,
      disableWebTools: true,
    })

    // 同 id 已有持久化记录的派生会话优先保留该记录（即使 source 是 startup），不被父策略覆盖。
    const root4 = tempProfile()
    fs.mkdirSync(path.dirname(stateFile(root4)), { recursive: true })
    fs.writeFileSync(stateFile(root4), JSON.stringify({
      version: 1,
      sessions: {
        parent: { locked: true, disableOpenViking: false, disableWebTools: false },
        'kept-rewind': { locked: true, disableOpenViking: true, disableWebTools: false },
        'kept-side': { locked: true, disableOpenViking: false, disableWebTools: true },
        'kept-subagent': { locked: true, disableOpenViking: true, disableWebTools: true },
      },
    }), 'utf8')
    const p4 = createPolicies(makeCtx(root4))
    assert.deepEqual(p4.attach(makeDerived('kept-rewind', 'rewind', 'parent'), 'startup'), {
      locked: true,
      disableOpenViking: true,
      disableWebTools: false,
    })
    assert.deepEqual(p4.attach(makeDerived('kept-side', 'side', 'parent'), 'startup'), {
      locked: true,
      disableOpenViking: false,
      disableWebTools: true,
    })
    assert.deepEqual(p4.attach(makeSubagent('kept-subagent', 'parent'), 'startup'), {
      locked: true,
      disableOpenViking: true,
      disableWebTools: true,
    })
    assert.throws(() => p4.set('kept-rewind', { disableOpenViking: false }), /locked/)

    // 不扩大到普通新建：没有派生 origin/parentSession 的会话即使父会话已禁用也仍是新空白。
    const root5 = tempProfile()
    const p5 = createPolicies(makeCtx(root5))
    p5.attach(makeAgent('disabled-parent'), 'startup')
    p5.set('disabled-parent', { disableOpenViking: true, disableWebTools: true })
    p5.lock('disabled-parent')
    for (const agent of [
      makeAgent('ordinary-new'),
      makeAgent('plain-with-parent', { header: { parentSession: 'disabled-parent' } }),
      makeAgent('side-without-parent', { header: { origin: 'side' } }),
      makeAgent('rewind-without-parent', { header: { origin: 'rewind' } }),
    ]) {
      assert.deepEqual(p5.attach(agent, 'startup'), defaults)
      assert.deepEqual(p5.set(agent.id, { disableOpenViking: false, disableWebTools: false }), defaults)
      assert.deepEqual(p5.lock(agent.id), lockedDefaults)
    }
    // 普通新建被锁定后仍可独立于父会话恢复为其自己的默认策略。
    const p5restored = createPolicies(makeCtx(root5))
    assert.deepEqual(p5restored.attach(makeAgent('ordinary-new'), 'resume'), lockedDefaults)
  }

  // ── 7. 多会话隔离：设置、锁定、卸载互不影响 ─────────────────────────────────────────
  {
    const root = tempProfile()
    const policies = createPolicies(makeCtx(root))
    const a = makeAgent('sess-a')
    const b = makeAgent('sess-b')
    policies.attach(a, 'startup')
    policies.attach(b, 'startup')
    policies.set('sess-a', { disableOpenViking: true })
    assert.deepEqual(policies.get('sess-b'), defaults)
    policies.lock('sess-a')
    assert.deepEqual(policies.get('sess-b'), defaults)
    assert.deepEqual(policies.set('sess-b', { disableWebTools: true }), {
      locked: false,
      disableOpenViking: false,
      disableWebTools: true,
    })
    policies.detach('sess-a')
    assert.deepEqual(policies.get('sess-b'), { locked: false, disableOpenViking: false, disableWebTools: true })
    const restored = createPolicies(makeCtx(root))
    assert.deepEqual(restored.attach(makeAgent('sess-a'), 'resume'), {
      locked: true,
      disableOpenViking: true,
      disableWebTools: false,
    })
    assert.deepEqual(restored.attach(makeAgent('sess-b'), 'resume'), {
      locked: false,
      disableOpenViking: false,
      disableWebTools: true,
    })
  }

  // ── 7b. 意外同 id 的 startup：不得清掉已锁定记录，保留旧策略失败关闭 ─────────────────
  {
    const root = tempProfile()
    const ctx = makeCtx(root)
    const first = createPolicies(ctx)
    first.attach(makeAgent('same-id'), 'startup')
    first.set('same-id', { disableOpenViking: true, disableWebTools: true })
    first.lock('same-id')
    const before = fs.readFileSync(sessionFile(root, 'same-id'), 'utf8')

    const second = createPolicies(ctx)
    assert.deepEqual(second.attach(makeAgent('same-id'), 'startup'), {
      locked: true,
      disableOpenViking: true,
      disableWebTools: true,
    })
    assert.throws(() => second.set('same-id', { disableOpenViking: false, disableWebTools: false }), /locked/)
    assert.equal(fs.readFileSync(sessionFile(root, 'same-id'), 'utf8'), before)
  }

  // ── 8. 写盘失败：lock 抛错且不把未持久化的状态当成已锁定；修复后可重试 ─────────────
  {
    const root = tempProfile()
    const ctx = makeCtx(root)
    const id = 'write-fail'
    const policies = createPolicies(ctx)
    policies.attach(makeAgent(id), 'startup')
    policies.set(id, { disableOpenViking: true, disableWebTools: true })

    // 目标路径被同名目录占住 → atomic rename 失败（模拟 lock/set 写盘失败）。
    const dest = sessionFile(root, id)
    fs.rmSync(dest, { force: true })
    fs.mkdirSync(dest, { recursive: true })
    assert.throws(() => policies.lock(id), /策略|policy|写入|persist/i)
    assert.deepEqual(policies.get(id), { locked: false, disableOpenViking: true, disableWebTools: true })
    // 失败的持久化不得把未落盘的选择当成已生效：未锁定的草稿仍保持失败前状态且可重试。
    assert.throws(() => policies.set(id, { disableOpenViking: false, disableWebTools: true }), /策略|policy|写入|persist/i)
    assert.deepEqual(policies.get(id), { locked: false, disableOpenViking: true, disableWebTools: true })
    // 清理故障注入与临时残留后，set/lock 都可重试成功。
    fs.rmSync(dest, { recursive: true, force: true })
    const dirEntries = fs.readdirSync(sessionsDir(root))
    assert.deepEqual(dirEntries, [], '失败的原子写不应留下临时文件')
    assert.deepEqual(policies.set(id, { disableOpenViking: false, disableWebTools: true }), {
      locked: false,
      disableOpenViking: false,
      disableWebTools: true,
    })
    assert.deepEqual(policies.set(id, { disableOpenViking: true, disableWebTools: true }), {
      locked: false,
      disableOpenViking: true,
      disableWebTools: true,
    })
    assert.deepEqual(JSON.parse(fs.readFileSync(dest, 'utf8')), {
      version: 2,
      id,
      locked: false,
      managed: true,
      disableOpenViking: true,
      disableWebTools: true,
    })
    assert.deepEqual(policies.lock(id), { locked: true, disableOpenViking: true, disableWebTools: true })
    assert.deepEqual(createPolicies(ctx).attach(makeAgent(id), 'resume'), {
      locked: true,
      disableOpenViking: true,
      disableWebTools: true,
    })
  }

  // ── 9. 读取/解析失败：插件初始化不静默当空存储，任何附着/读取都失败关闭 ──────────────
  {
    // 损坏 JSON。
    const root = tempProfile()
    fs.mkdirSync(path.dirname(stateFile(root)), { recursive: true })
    fs.writeFileSync(stateFile(root), '{not json', 'utf8')
    const policies = createPolicies(makeCtx(root))
    assert.throws(() => policies.attach(makeAgent('x'), 'startup'), /策略|policy|读取|parse/i)
    assert.throws(() => policies.get('x'), /策略|policy|读取|parse/i)

    // 结构不合法（字段不是布尔）。
    const root2 = tempProfile()
    fs.mkdirSync(path.dirname(stateFile(root2)), { recursive: true })
    fs.writeFileSync(
      stateFile(root2),
      JSON.stringify({ version: 1, sessions: { x: { locked: true, disableOpenViking: 'yes', disableWebTools: false } } }),
      'utf8',
    )
    const badShape = createPolicies(makeCtx(root2))
    assert.throws(() => badShape.attach(makeAgent('x'), 'resume'))

    // 读路径是目录（I/O 读取错误）。
    const root3 = tempProfile()
    fs.mkdirSync(stateFile(root3), { recursive: true })
    const unreadable = createPolicies(makeCtx(root3))
    assert.throws(() => unreadable.attach(makeAgent('x'), 'startup'))

    // 新版每会话 v2 记录损坏同样失败关闭，不能只依赖旧文件校验。
    const rootV2 = tempProfile()
    fs.mkdirSync(sessionsDir(rootV2), { recursive: true })
    fs.writeFileSync(sessionFile(rootV2, 'broken-v2'), '{oops', 'utf8')
    const brokenV2 = createPolicies(makeCtx(rootV2))
    assert.throws(() => brokenV2.attach(makeAgent('broken-v2'), 'startup'), /策略|policy|读取|parse/i)

    // 没有 profileContext.dir 时只接受绝对路径的 DSH_PROFILE_DIR 回退；
    // 本用例临时清掉/改写环境变量，绝不碰运行时真实 profile。
    const savedProfileDir = process.env.DSH_PROFILE_DIR
    try {
      delete process.env.DSH_PROFILE_DIR
      const noProfile = createPolicies({ get: () => undefined })
      assert.throws(() => noProfile.attach(makeAgent('x'), 'startup'), /profileContext|DSH_PROFILE_DIR/i)
      assert.throws(() => noProfile.get('x'))

      process.env.DSH_PROFILE_DIR = 'relative-not-allowed'
      const relative = createPolicies({ get: () => undefined })
      assert.throws(() => relative.attach(makeAgent('x'), 'startup'), /DSH_PROFILE_DIR|profile/i)

      // 已验证的绝对路径回退：状态落在该临时 profile 下，而不是真实 profile。
      const fallbackRoot = tempProfile()
      process.env.DSH_PROFILE_DIR = fallbackRoot
      const fallback = createPolicies({ get: () => undefined })
      fallback.attach(makeAgent('env-session'), 'startup')
      fallback.set('env-session', { disableOpenViking: true, disableWebTools: false })
      assert.deepEqual(fallback.lock('env-session'), {
        locked: true,
        disableOpenViking: true,
        disableWebTools: false,
      })
      assert.equal(fs.existsSync(sessionFile(fallbackRoot, 'env-session')), true)
    } finally {
      if (savedProfileDir === undefined) delete process.env.DSH_PROFILE_DIR
      else process.env.DSH_PROFILE_DIR = savedProfileDir
    }
  }

  // ── 10. 同一 profile 的两个策略实例写不同会话：不得整表覆盖导致丢更新 ─────────────
  {
    const root = tempProfile()
    const ctx = makeCtx(root)
    // 两个实例都在任何写入前加载，各自持有初始空视图。
    const first = createPolicies(ctx)
    const second = createPolicies(ctx)
    first.attach(makeAgent('inst-a'), 'startup')
    second.attach(makeAgent('inst-b'), 'startup')
    first.set('inst-a', { disableOpenViking: true, disableWebTools: false })
    second.set('inst-b', { disableOpenViking: false, disableWebTools: true })
    assert.deepEqual(first.lock('inst-a'), { locked: true, disableOpenViking: true, disableWebTools: false })
    assert.deepEqual(second.lock('inst-b'), { locked: true, disableOpenViking: false, disableWebTools: true })

    // 冷恢复必须同时看到两个会话，且各自策略/锁定状态不丢。
    const recovered = createPolicies(ctx)
    assert.deepEqual(recovered.attach(makeAgent('inst-a'), 'resume'), {
      locked: true,
      disableOpenViking: true,
      disableWebTools: false,
    })
    assert.deepEqual(recovered.attach(makeAgent('inst-b'), 'resume'), {
      locked: true,
      disableOpenViking: false,
      disableWebTools: true,
    })
    assert.throws(() => recovered.set('inst-a', { disableOpenViking: false, disableWebTools: false }), /locked/)
    assert.throws(() => recovered.set('inst-b', { disableOpenViking: true, disableWebTools: false }), /locked/)

    // 新实例交替换写更多会话（先加载再写、写时已有旧会话已落盘）也不得覆盖彼此。
    const third = createPolicies(ctx)
    third.attach(makeAgent('inst-c'), 'startup')
    third.set('inst-c', { disableOpenViking: true, disableWebTools: true })
    assert.deepEqual(third.lock('inst-c'), { locked: true, disableOpenViking: true, disableWebTools: true })
    const fourth = createPolicies(ctx)
    fourth.attach(makeAgent('inst-d'), 'startup')
    fourth.set('inst-d', { disableOpenViking: false, disableWebTools: true })
    assert.deepEqual(fourth.lock('inst-d'), { locked: true, disableOpenViking: false, disableWebTools: true })

    const all = createPolicies(ctx)
    assert.deepEqual(all.attach(makeAgent('inst-a'), 'resume'), {
      locked: true,
      disableOpenViking: true,
      disableWebTools: false,
    })
    assert.deepEqual(all.attach(makeAgent('inst-b'), 'resume'), {
      locked: true,
      disableOpenViking: false,
      disableWebTools: true,
    })
    assert.deepEqual(all.attach(makeAgent('inst-c'), 'resume'), {
      locked: true,
      disableOpenViking: true,
      disableWebTools: true,
    })
    assert.deepEqual(all.attach(makeAgent('inst-d'), 'resume'), {
      locked: true,
      disableOpenViking: false,
      disableWebTools: true,
    })
  }

  // ── 11. 旧版 v1 合并记录兼容：只读合并不改写，新写入落每会话文件，同 id 新文件优先 ──
  {
    const root = tempProfile()
    fs.mkdirSync(path.dirname(stateFile(root)), { recursive: true })
    const legacyText = JSON.stringify({
      version: 1,
      sessions: {
        'legacy-ov': { locked: true, disableOpenViking: true, disableWebTools: false },
        'legacy-web': { locked: true, disableOpenViking: false, disableWebTools: true },
        'legacy-override': { locked: true, disableOpenViking: false, disableWebTools: false },
      },
    })
    fs.writeFileSync(stateFile(root), legacyText, 'utf8')
    // 若同 id 已有新版每会话文件，加载时它覆盖旧合并文件里的记录。
    fs.mkdirSync(sessionsDir(root), { recursive: true })
    fs.writeFileSync(sessionFile(root, 'legacy-override'), JSON.stringify({
      version: 2,
      id: 'legacy-override',
      locked: true,
      disableOpenViking: true,
      disableWebTools: true,
    }), 'utf8')

    const policies = createPolicies(makeCtx(root))
    assert.deepEqual(policies.attach(makeAgent('legacy-ov'), 'resume'), {
      locked: true,
      disableOpenViking: true,
      disableWebTools: false,
    })
    assert.deepEqual(policies.attach(makeAgent('legacy-web'), 'resume'), {
      locked: true,
      disableOpenViking: false,
      disableWebTools: true,
    })
    assert.deepEqual(policies.attach(makeAgent('legacy-override'), 'resume'), {
      locked: true,
      disableOpenViking: true,
      disableWebTools: true,
    })
    assert.throws(() => policies.set('legacy-ov', { disableOpenViking: false }), /locked/)

    // 新会话只写自己的文件；旧合并文件保持原样，旧记录也不被重写成新文件。
    policies.attach(makeAgent('new-after-legacy'), 'startup')
    policies.set('new-after-legacy', { disableOpenViking: false, disableWebTools: true })
    assert.deepEqual(policies.lock('new-after-legacy'), {
      locked: true,
      disableOpenViking: false,
      disableWebTools: true,
    })
    assert.equal(fs.readFileSync(stateFile(root), 'utf8'), legacyText)
    assert.equal(fs.existsSync(sessionFile(root, 'legacy-ov')), false)
    assert.equal(fs.existsSync(sessionFile(root, 'new-after-legacy')), true)

    // 冷恢复：旧记录与新记录都可见。
    const recovered = createPolicies(makeCtx(root))
    assert.deepEqual(recovered.attach(makeAgent('legacy-ov'), 'resume'), {
      locked: true,
      disableOpenViking: true,
      disableWebTools: false,
    })
    assert.deepEqual(recovered.attach(makeAgent('legacy-web'), 'resume'), {
      locked: true,
      disableOpenViking: false,
      disableWebTools: true,
    })
    assert.deepEqual(recovered.attach(makeAgent('new-after-legacy'), 'resume'), {
      locked: true,
      disableOpenViking: false,
      disableWebTools: true,
    })
  }
} finally {
  for (const dir of tempRoots.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

console.log('lib/session-policy.js: session policy assertions passed')
