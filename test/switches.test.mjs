// 客户端会话双开关测试：不开浏览器，用带 hook 运行时的极简 react 把 client.js 跑起来。
//
// 覆盖：
// 1. 独立 toolboxPrivacy Remote 描述符：strict codec、类型符号、payload 校验，且与 Host MANIFEST 对齐；
// 2. apply 注册 conversation.hero.options；
// 3. 新建页的读取/保存中/成功/失败状态、memoryReady=false 时只禁用 OpenViking 且给出说明；
// 4. 读取/保存未确认或失败时通过 conversation.blocks 阻塞 composer，不按默认允许发送；
// 5. 快速切换的串行保存与旧响应丢弃；会话复用重置；卸载清理；不覆盖其他插件的 block。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { MANIFEST as HOST_MANIFEST } from '../lib/privacy-service.js'

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

// ── 可驱动 hooks 的极简 React ───────────────────────────────────────────────
const liveRuntimes = new Set()

function createReactRuntime() {
  const state = {
    component: null,
    props: null,
    hooks: [],
    pendingEffects: [],
    dirty: false,
    tree: null,
  }

  function render() {
    state.dirty = false
    let cursor = 0
    const useState = (initial) => {
      const i = cursor++
      if (state.hooks[i] === undefined) {
        state.hooks[i] = { kind: 'state', value: typeof initial === 'function' ? initial() : initial }
      }
      const slot = state.hooks[i]
      assert.equal(slot.kind, 'state')
      const setState = (next) => {
        const value = typeof next === 'function' ? next(slot.value) : next
        if (Object.is(value, slot.value)) return
        slot.value = value
        state.dirty = true
      }
      return [slot.value, setState]
    }
    const useRef = (initial) => {
      const i = cursor++
      if (state.hooks[i] === undefined) state.hooks[i] = { kind: 'ref', current: initial }
      assert.equal(state.hooks[i].kind, 'ref')
      return state.hooks[i]
    }
    const useEffect = (effect, deps) => {
      const i = cursor++
      const prev = state.hooks[i]
      const changed = prev === undefined || deps === undefined || deps.length !== prev.deps?.length
        || deps.some((dep, j) => !Object.is(dep, prev.deps[j]))
      if (!changed) return
      state.hooks[i] = {
        kind: 'effect',
        deps,
        effect,
        cleanup: prev?.cleanup,
        pending: true,
      }
      state.pendingEffects.push(i)
    }
    const useCallback = (fn) => {
      cursor++
      return fn
    }
    const useMemo = (fn) => {
      cursor++
      return fn()
    }
    globalThis.__TB_REACT_RUNTIME__ = { useState, useRef, useEffect, useCallback, useMemo }
    state.tree = state.component(state.props)
    const effects = state.pendingEffects
    state.pendingEffects = []
    for (const i of effects) {
      const slot = state.hooks[i]
      if (slot === undefined || slot.pending !== true) continue
      slot.pending = false
      if (typeof slot.cleanup === 'function') {
        const cleanup = slot.cleanup
        slot.cleanup = undefined
        cleanup()
      }
      const returned = slot.effect()
      slot.cleanup = typeof returned === 'function' ? returned : undefined
    }
  }

  function flush() {
    let guard = 0
    while (state.dirty && guard++ < 100) render()
    if (state.dirty) throw new Error('react runtime did not settle')
  }

  const React = {
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children: children.flat(Infinity).filter(child => child !== null && child !== undefined && child !== false && child !== true) }
    },
    useState: (...args) => globalThis.__TB_REACT_RUNTIME__.useState(...args),
    useRef: (...args) => globalThis.__TB_REACT_RUNTIME__.useRef(...args),
    useEffect: (...args) => globalThis.__TB_REACT_RUNTIME__.useEffect(...args),
    useCallback: (...args) => globalThis.__TB_REACT_RUNTIME__.useCallback(...args),
    useMemo: (...args) => globalThis.__TB_REACT_RUNTIME__.useMemo(...args),
  }

  const api = {
    React,
    mount(component, props) {
      state.component = component
      state.props = props
      state.hooks = []
      state.pendingEffects = []
      state.dirty = true
      render()
      flush()
    },
    setProps(props) {
      state.props = props
      state.dirty = true
      flush()
    },
    flush,
    unmount() {
      for (const slot of state.hooks) {
        if (slot?.kind === 'effect' && typeof slot.cleanup === 'function') {
          const cleanup = slot.cleanup
          slot.cleanup = undefined
          cleanup()
        }
      }
      state.component = null
      state.hooks = []
      state.dirty = false
    },
    tree: () => state.tree,
  }
  liveRuntimes.add(api)
  return api
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function createBlocks() {
  const sessions = new Map()
  const history = []
  const entry = (id) => {
    if (!sessions.has(id)) sessions.set(id, { value: undefined, listeners: new Set() })
    return sessions.get(id)
  }
  const api = {
    set(id, block) {
      const row = entry(id)
      row.value = block
      history.push({ id, reason: block?.reason ?? null })
      for (const listener of [...row.listeners]) listener()
    },
    storeFor(id) {
      const row = entry(id)
      return {
        getSnapshot: () => row.value,
        subscribe(listener) {
          row.listeners.add(listener)
          return () => row.listeners.delete(listener)
        },
      }
    },
    forget(id) {
      sessions.delete(id)
    },
  }
  return {
    api,
    history,
    current: id => entry(id).value,
    listenerCount: id => entry(id).listeners.size,
  }
}

function createHarness({ legacyRemoteKeys = false } = {}) {
  const react = createReactRuntime()
  const sandbox = {
    window: { __ModuleLoader__: { load: (definition) => { sandbox.bundle = definition } } },
    console,
    setTimeout,
    clearTimeout,
    navigator: {},
  }
  sandbox.globalThis = sandbox
  sandbox.__TB_REACT_RUNTIME__ = undefined
  vm.runInNewContext(source, sandbox, { filename: 'client.js' })
  const requests = []
  const exported = sandbox.bundle.factory((id) => {
    requests.push(id)
    if (id === 'react') return react.React
    throw new Error(`unexpected module ${id}`)
  })

  const registered = []
  let contribution
  let dictionaries = null
  const blocks = createBlocks()
  const remoteCalls = { get: [], set: [], confirm: [] }
  const pending = { get: [], set: [], confirm: [] }
  let inFlightSet = 0
  let maxInFlightSet = 0
  const remote = {
    get(payload) {
      remoteCalls.get.push({ ...payload })
      const next = pending.get.shift()
      if (next === undefined) throw new Error('unexpected privacy get')
      return next.promise
    },
    set(payload) {
      remoteCalls.set.push({ ...payload })
      inFlightSet += 1
      maxInFlightSet = Math.max(maxInFlightSet, inFlightSet)
      const next = pending.set.shift()
      if (next === undefined) throw new Error('unexpected privacy set')
      return next.promise.finally(() => { inFlightSet -= 1 })
    },
    confirm(payload) {
      remoteCalls.confirm.push({ ...payload })
      const next = pending.confirm.shift()
      if (next === undefined) throw new Error('unexpected privacy confirm')
      return next.promise
    },
  }
  const panelRemote = {
    state() {
      return Promise.resolve({ ok: true, value: { toolTotal: 0 } })
    },
  }
  const privacyRemoteKey = legacyRemoteKeys ? 'remote.toolboxPrivacy' : 'remote:toolboxPrivacy'
  const panelRemoteKey = legacyRemoteKeys ? 'remote.toolbox' : 'remote:toolbox'
  const ctx = {
    effect(fn) {
      const dispose = fn()
      return () => dispose?.()
    },
    on: () => () => {},
    get(key) {
      if (key === 'conversation') return { blocks: blocks.api }
      if (key === privacyRemoteKey) return remote
      if (key === panelRemoteKey) return panelRemote
      return undefined
    },
    locale: {
      register(_ns, dicts) {
        dictionaries = dicts
        return () => {}
      },
      bind() {
        return (key) => dictionaries?.en?.[key] ?? key
      },
    },
    remote: {
      $mount(value) {
        contribution = value
        return Promise.resolve(() => {})
      },
    },
    slots: {
      inject(_name, fn) {
        return fn()
      },
      register(options, component) {
        registered.push({ options, component })
        return () => {}
      },
    },
  }
  exported.apply(ctx)

  const hero = registered.find(row => row.options.name === 'conversation.hero.options')
  assert.ok(hero, '没有注册 conversation.hero.options')

  return {
    react,
    exported,
    registered,
    blocks,
    remoteCalls,
    requests,
    get contribution() { return contribution },
    get dictionaries() { return dictionaries },
    expectGet() {
      const d = deferred()
      pending.get.push(d)
      return d
    },
    expectSet() {
      const d = deferred()
      pending.set.push(d)
      return d
    },
    expectConfirm() {
      const d = deferred()
      pending.confirm.push(d)
      return d
    },
    maxInFlightSet: () => maxInFlightSet,
    mount: (sessionId = 's1') => react.mount(hero.component, { sessionId }),
    hero,
    en: key => dictionaries?.en?.[key] ?? key,
  }
}

async function settle(...fns) {
  for (const fn of fns) fn()
  await new Promise(resolve => setImmediate(resolve))
  for (const runtime of liveRuntimes) runtime.flush()
  await new Promise(resolve => setImmediate(resolve))
  for (const runtime of liveRuntimes) runtime.flush()
}

function walk(node, visit) {
  if (node === null || node === undefined || typeof node !== 'object') return
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit)
    return
  }
  visit(node)
  if (node.children !== undefined) walk(node.children, visit)
}

function findAll(tree, predicate) {
  const found = []
  walk(tree, node => { if (predicate(node)) found.push(node) })
  return found
}

function textOf(tree) {
  const parts = []
  walk(tree, node => {
    for (const child of node.children ?? []) {
      if (typeof child === 'string' || typeof child === 'number') parts.push(String(child))
    }
  })
  return parts.join(' ')
}

function privacyRoot(react) {
  const roots = findAll(react.tree(), node => node.props?.className === 'TB_privacy')
  assert.equal(roots.length, 1, '应该渲染一个工具箱选项组')
  return roots[0]
}

function privacyState(react) {
  return privacyRoot(react).props['data-privacy-state']
}

function switchOf(react, field) {
  const switches = findAll(react.tree(), node => node.props?.role === 'switch' && node.props?.['data-field'] === field)
  assert.equal(switches.length, 1, `应该只有一个 ${field} 开关`)
  return switches[0]
}

function retryOf(react) {
  return findAll(react.tree(), node => node.props?.['data-action'] === 'retry')
}

function statusOf(react) {
  const rows = findAll(react.tree(), node => node.props?.role === 'status')
  assert.equal(rows.length, 1, '应该有一个状态提示')
  return rows[0]
}

function snapshot(flags) {
  return { ok: true, value: { disableOpenViking: false, disableWebTools: false, locked: false, memoryReady: true, ...flags } }
}

// ── 1. 描述符契约 + 与 Host MANIFEST 对齐 ────────────────────────────────────
{
  const harness = createHarness()
  const descriptors = Array.from(harness.contribution.descriptors).filter(d => d.namespace === 'toolboxPrivacy')
  assert.deepEqual(descriptors.map(d => d.method).sort(), ['confirm', 'get', 'set'])
  const get = descriptors.find(d => d.method === 'get')
  const set = descriptors.find(d => d.method === 'set')
  const confirm = descriptors.find(d => d.method === 'confirm')
  for (const [descriptor, symbol] of [
    [get, '@littleplus/dsh-toolbox#PrivacyGet'],
    [set, '@littleplus/dsh-toolbox#PrivacySet'],
    [confirm, '@littleplus/dsh-toolbox#PrivacyConfirm'],
  ]) {
    assert.equal(descriptor.service, 'toolboxPrivacy')
    assert.equal(descriptor.namespace, 'toolboxPrivacy')
    assert.equal(descriptor.invocation.kind, 'direct')
    assert.equal(descriptor.result.mode, 'src-json')
    assert.equal(descriptor.parameters.length, 1)
    assert.equal(descriptor.parameters[0].wire, 'payload')
    assert.equal(descriptor.parameters[0].source, 'json')
    assert.equal(descriptor.parameters[0].codec.mode, 'strict')
    assert.equal(descriptor.parameters[0].codec.typeSymbol, symbol)
    assert.equal(typeof descriptor.parameters[0].codec.create().parse, 'function')
  }
  const parseGet = get.parameters[0].codec.create().parse
  const parseSet = set.parameters[0].codec.create().parse
  const parseConfirm = confirm.parameters[0].codec.create().parse
  assert.deepEqual({ ...parseGet({ sessionId: 's1' }) }, { sessionId: 's1' })
  assert.throws(() => parseGet({}))
  assert.throws(() => parseGet({ sessionId: '   ' }))
  assert.deepEqual({ ...parseConfirm({ sessionId: 's1' }) }, { sessionId: 's1' })
  assert.throws(() => parseConfirm({}))
  assert.throws(() => parseConfirm({ sessionId: '' }))
  const payload = { sessionId: 's1', disableOpenViking: true, disableWebTools: true }
  assert.deepEqual({ ...parseSet(payload) }, payload)
  assert.throws(() => parseSet({ ...payload, disableOpenViking: 'true' }))
  assert.throws(() => parseSet({ ...payload, disableWebTools: 1 }))
  assert.throws(() => parseSet({ sessionId: '', disableOpenViking: false, disableWebTools: false }))

  // 客户端描述符与 Host MANIFEST 的 wire / typeSymbol / result 必须完全一致。
  const hostPrivacy = new Map(HOST_MANIFEST.invocations
    .filter(row => row.namespace === 'toolboxPrivacy')
    .map(row => [`${row.namespace}/${row.method}`, row]))
  assert.deepEqual([...hostPrivacy.keys()].sort(), ['toolboxPrivacy/confirm', 'toolboxPrivacy/get', 'toolboxPrivacy/set'])
  for (const clientRow of descriptors) {
    const hostRow = hostPrivacy.get(`${clientRow.namespace}/${clientRow.method}`)
    assert.ok(hostRow, `Host MANIFEST 缺少 ${clientRow.method}`)
    assert.deepEqual(
      Array.from(clientRow.parameters, p => [p.wire, p.codec.mode, p.codec.typeSymbol]),
      hostRow.parameters.map(p => [p.wire, p.codec.mode, p.codec.typeSymbol]),
    )
    assert.equal(clientRow.result.mode, hostRow.result.mode)
    assert.equal(clientRow.service, hostRow.service)
  }
  // 原 toolbox 命名空间不受影响。
  assert.deepEqual(Array.from(harness.contribution.descriptors).filter(d => d.namespace === 'toolbox').map(d => d.method).sort(), ['deleteGroup', 'moveGroup', 'preview', 'saveGroup', 'state'])
}

// ── 2. 注册槽位与既有注册不回归 ───────────────────────────────────────────────
{
  const harness = createHarness()
  assert.equal(harness.registered.length, 3)
  assert.deepEqual(harness.registered.map(r => r.options.name).filter(Boolean).sort(), ['conversation.hero.options', 'main', 'sidebar.panellist'])
  const hero = harness.registered.find(r => r.options.name === 'conversation.hero.options')
  assert.equal(typeof hero.options.id, 'string')
  assert.ok(hero.options.id.length > 0)
  assert.equal(typeof hero.options.order, 'number')
  assert.equal(typeof hero.component, 'function')
}

// ── 3. 新建：读取中阻塞；memoryReady=false 只禁用 OpenViking；保存中→成功 ─────
{
  const harness = createHarness()
  const get1 = harness.expectGet()
  const confirm1 = harness.expectConfirm()
  harness.mount('s-new')
  await settle()
  assert.deepEqual(harness.remoteCalls.get, [{ sessionId: 's-new' }])
  assert.equal(harness.remoteCalls.set.length, 0)
  assert.equal(privacyState(harness.react), 'loading')
  assert.equal(statusOf(harness.react).props['data-status'], 'loading')
  assert.equal(switchOf(harness.react, 'disableOpenViking').props.disabled, true)
  assert.equal(switchOf(harness.react, 'disableWebTools').props.disabled, true)
  assert.equal(switchOf(harness.react, 'disableOpenViking').props['aria-checked'], false)
  assert.equal(switchOf(harness.react, 'disableWebTools').props['aria-checked'], false)
  // 样式必须随新对话选项一起渲染，不能依赖用户先打开过工具箱面板。
  const styleNodes = findAll(harness.react.tree(), node => node.type === 'style')
  assert.equal(styleNodes.length, 1, '新对话开关应自带一份工具箱样式')
  assert.match(textOf(styleNodes[0]), /\.TB_privacyThumb[^{]*\{[^}]*border-radius:50%/)
  assert.match(textOf(styleNodes[0]), /translateX\(14px\)/)
  assert.equal(harness.blocks.current('s-new')?.reason, harness.en('privacyBlockLoading'))
  assert.equal(retryOf(harness.react).length, 0)

  get1.resolve(snapshot({ memoryReady: false }))
  await settle()
  // unlocked 快照（包括默认 false/false）必须先经 confirm 原样确认，确认返回前不得解除阻塞。
  assert.equal(harness.remoteCalls.confirm.length, 1)
  assert.deepEqual(harness.remoteCalls.confirm[0], { sessionId: 's-new' })
  assert.equal(privacyState(harness.react), 'loading')
  assert.equal(harness.blocks.current('s-new')?.reason, harness.en('privacyBlockLoading'))
  assert.equal(switchOf(harness.react, 'disableWebTools').props.disabled, true)
  assert.equal(harness.remoteCalls.set.length, 0)
  confirm1.resolve(snapshot({ memoryReady: false }))
  await settle()
  assert.equal(privacyState(harness.react), 'ready')
  assert.equal(harness.blocks.current('s-new'), undefined)
  const openSwitch = switchOf(harness.react, 'disableOpenViking')
  const webSwitch = switchOf(harness.react, 'disableWebTools')
  assert.equal(openSwitch.props.disabled, true)
  assert.equal(openSwitch.props['aria-checked'], false)
  assert.equal(webSwitch.props.disabled, false)
  assert.equal(webSwitch.props['aria-checked'], false)
  const hints = findAll(harness.react.tree(), node => node.props?.['data-role'] === 'memory-unavailable')
  assert.equal(hints.length, 1)
  assert.equal(textOf(hints[0]), harness.en('privacyMemoryUnavailable'))
  assert.ok(textOf(hints[0]).length > 0)

  // memoryReady=false 时点击 OpenViking 不应发出 set，也不改变勾选。
  switchOf(harness.react, 'disableOpenViking').props.onClick()
  harness.react.flush()
  assert.equal(harness.remoteCalls.set.length, 0)
  assert.equal(privacyState(harness.react), 'ready')

  // 勾选 Web：立即显示保存中并阻塞 composer，确认前不能显示为已生效。
  const set1 = harness.expectSet()
  switchOf(harness.react, 'disableWebTools').props.onClick()
  harness.react.flush()
  assert.equal(harness.remoteCalls.set.length, 1)
  assert.deepEqual(harness.remoteCalls.set[0], { sessionId: 's-new', disableOpenViking: false, disableWebTools: true })
  assert.equal(privacyState(harness.react), 'saving')
  assert.equal(statusOf(harness.react).props['data-status'], 'saving')
  assert.equal(switchOf(harness.react, 'disableWebTools').props['aria-checked'], false, '未确认的选择不能显示为已生效')
  assert.equal(switchOf(harness.react, 'disableWebTools').props['data-pending'], 'true')
  assert.equal(harness.blocks.current('s-new')?.reason, harness.en('privacyBlockSaving'))
  assert.notEqual(privacyState(harness.react), 'saved')

  set1.resolve(snapshot({ disableWebTools: true, memoryReady: false }))
  await settle()
  assert.equal(privacyState(harness.react), 'saved')
  assert.equal(statusOf(harness.react).props['data-status'], 'saved')
  assert.equal(switchOf(harness.react, 'disableWebTools').props['aria-checked'], true)
  assert.equal(switchOf(harness.react, 'disableWebTools').props['data-pending'], 'false')
  assert.equal(switchOf(harness.react, 'disableOpenViking').props.disabled, true, 'Web 保存成功后 memoryReady=false 仍禁用 OpenViking')
  assert.equal(harness.blocks.current('s-new'), undefined)
  assert.equal(harness.maxInFlightSet(), 1)
}

// ── 4. 读取出错不得按默认允许：保持阻塞，可重试恢复 ──────────────────────────
{
  const harness = createHarness()
  const get1 = harness.expectGet()
  harness.mount('s-load-fail')
  await settle()
  assert.equal(privacyState(harness.react), 'loading')
  get1.resolve({ ok: false, error: { code: 'gateway/internal', message: 'offline' } })
  await settle()
  assert.equal(privacyState(harness.react), 'load-error')
  assert.equal(statusOf(harness.react).props['data-status'], 'load-error')
  assert.equal(switchOf(harness.react, 'disableOpenViking').props.disabled, true)
  assert.equal(switchOf(harness.react, 'disableWebTools').props.disabled, true)
  assert.equal(harness.blocks.current('s-load-fail')?.reason, harness.en('privacyBlockLoadFailed'))
  assert.equal(harness.remoteCalls.set.length, 0)
  assert.equal(harness.remoteCalls.confirm.length, 0)
  const retries = retryOf(harness.react)
  assert.equal(retries.length, 1)

  const get2 = harness.expectGet()
  const confirm2 = harness.expectConfirm()
  retries[0].props.onClick()
  harness.react.flush()
  assert.equal(harness.remoteCalls.get.length, 2)
  assert.deepEqual(harness.remoteCalls.get[1], { sessionId: 's-load-fail' })
  assert.equal(harness.blocks.current('s-load-fail')?.reason, harness.en('privacyBlockLoading'))
  get2.resolve(snapshot())
  await settle()
  assert.equal(harness.remoteCalls.confirm.length, 1)
  assert.deepEqual(harness.remoteCalls.confirm[0], { sessionId: 's-load-fail' })
  assert.equal(privacyState(harness.react), 'loading')
  assert.equal(harness.blocks.current('s-load-fail')?.reason, harness.en('privacyBlockLoading'))
  confirm2.resolve(snapshot())
  await settle()
  assert.equal(harness.remoteCalls.get.length, 2)
  assert.equal(privacyState(harness.react), 'ready')
  assert.equal(switchOf(harness.react, 'disableWebTools').props.disabled, false)
  assert.equal(harness.blocks.current('s-load-fail'), undefined)
}

// ── 5. 保存失败保持阻塞、不更新最终值；重试成功才解除 ────────────────────────
{
  const harness = createHarness()
  const get1 = harness.expectGet()
  const confirm1 = harness.expectConfirm()
  harness.mount('s-save-fail')
  await settle()
  get1.resolve(snapshot())
  await settle()
  confirm1.resolve(snapshot())
  await settle()
  assert.equal(privacyState(harness.react), 'ready')

  const set1 = harness.expectSet()
  switchOf(harness.react, 'disableOpenViking').props.onClick()
  harness.react.flush()
  assert.deepEqual(harness.remoteCalls.set[0], { sessionId: 's-save-fail', disableOpenViking: true, disableWebTools: false })
  assert.equal(privacyState(harness.react), 'saving')
  assert.equal(switchOf(harness.react, 'disableOpenViking').props['aria-checked'], false)
  assert.equal(harness.blocks.current('s-save-fail')?.reason, harness.en('privacyBlockSaving'))

  // 真实的保存失败：set 失败后复查到 Host 仍未锁定，不能把失败美化成锁定或已保存。
  const recheck = harness.expectGet()
  set1.reject(new Error('disk full'))
  recheck.resolve(snapshot({ locked: false }))
  await settle()
  assert.equal(harness.remoteCalls.get.length, 2)
  assert.deepEqual(harness.remoteCalls.get[1], { sessionId: 's-save-fail' })
  assert.equal(privacyState(harness.react), 'save-error')
  assert.equal(statusOf(harness.react).props['data-status'], 'save-error')
  assert.match(textOf(statusOf(harness.react)), /save|失败|Could/i)
  assert.equal(switchOf(harness.react, 'disableOpenViking').props['aria-checked'], false, '保存失败不能把待保存值当成已生效')
  assert.equal(harness.blocks.current('s-save-fail')?.reason, harness.en('privacyBlockSaveFailed'))
  assert.equal(privacyRoot(harness.react).props['data-not-applied'], 'false')
  const retries = retryOf(harness.react)
  assert.equal(retries.length, 1)
  assert.equal(switchOf(harness.react, 'disableWebTools').props.disabled, false)

  const set2 = harness.expectSet()
  retries[0].props.onClick()
  harness.react.flush()
  assert.equal(harness.remoteCalls.set.length, 2)
  assert.deepEqual(harness.remoteCalls.set[1], { sessionId: 's-save-fail', disableOpenViking: true, disableWebTools: false })
  assert.equal(privacyState(harness.react), 'saving')
  assert.equal(harness.blocks.current('s-save-fail')?.reason, harness.en('privacyBlockSaving'))
  set2.resolve(snapshot({ disableOpenViking: true }))
  await settle()
  assert.equal(privacyState(harness.react), 'saved')
  assert.equal(switchOf(harness.react, 'disableOpenViking').props['aria-checked'], true)
  assert.equal(harness.blocks.current('s-save-fail'), undefined)
}

// ── 5b. set 撞上已锁定的 Host：复查真实快照，收敛为锁定并解除阻塞，不伪装成功 ──
{
  const harness = createHarness()
  const get1 = harness.expectGet()
  const confirm1 = harness.expectConfirm()
  harness.mount('s-collision')
  await settle()
  get1.resolve(snapshot())
  await settle()
  confirm1.resolve(snapshot())
  await settle()
  assert.equal(privacyState(harness.react), 'ready')
  assert.equal(harness.remoteCalls.get.length, 1)

  const set1 = harness.expectSet()
  switchOf(harness.react, 'disableWebTools').props.onClick()
  harness.react.flush()
  assert.deepEqual(harness.remoteCalls.set[0], { sessionId: 's-collision', disableOpenViking: false, disableWebTools: true })
  assert.equal(privacyState(harness.react), 'saving')
  assert.equal(harness.blocks.current('s-collision')?.reason, harness.en('privacyBlockSaving'))

  // 并发首发已让 Host 锁定；set 被拒绝后客户端复查真实快照。
  const recheck = harness.expectGet()
  set1.reject(new Error('首次发送后不能修改开关'))
  await settle()
  assert.equal(harness.remoteCalls.get.length, 2)
  assert.deepEqual(harness.remoteCalls.get[1], { sessionId: 's-collision' })
  assert.equal(privacyState(harness.react), 'saving', '复查完成前仍保持阻塞，不能先放开')
  assert.equal(harness.blocks.current('s-collision')?.reason, harness.en('privacyBlockSaving'))

  recheck.resolve(snapshot({ locked: true, disableWebTools: false }))
  await settle()
  assert.equal(privacyState(harness.react), 'locked')
  assert.equal(privacyRoot(harness.react).props['data-not-applied'], 'true')
  assert.equal(statusOf(harness.react).props['data-status'], 'locked')
  assert.equal(statusOf(harness.react).props['data-tone'], 'error')
  assert.equal(textOf(statusOf(harness.react)), harness.en('privacyChoiceNotApplied'))
  assert.notEqual(textOf(statusOf(harness.react)), harness.en('privacySaved'))
  assert.equal(switchOf(harness.react, 'disableOpenViking').props.disabled, true)
  assert.equal(switchOf(harness.react, 'disableWebTools').props.disabled, true)
  assert.equal(switchOf(harness.react, 'disableWebTools').props['aria-checked'], false, '必须显示 Host 的真实值而不是待保存值')
  assert.equal(switchOf(harness.react, 'disableWebTools').props['data-pending'], 'false')
  assert.equal(harness.blocks.current('s-collision'), undefined, '确认已锁定后必须解除 composer 阻塞')
  assert.equal(retryOf(harness.react).length, 0, '锁定不可重试，不能永久停在保存失败')
  const setCalls = harness.remoteCalls.set.length
  switchOf(harness.react, 'disableWebTools').props.onClick()
  harness.react.flush()
  assert.equal(harness.remoteCalls.set.length, setCalls)
  assert.equal(privacyState(harness.react), 'locked')
}

// ── 6. 快速勾选竞态：串行写入、最新意图最终生效、旧响应不提前显示成功 ─────────
{
  const harness = createHarness()
  const get1 = harness.expectGet()
  const confirm1 = harness.expectConfirm()
  harness.mount('s-race')
  await settle()
  get1.resolve(snapshot())
  await settle()
  confirm1.resolve(snapshot())
  await settle()

  const set1 = harness.expectSet()
  const set2 = harness.expectSet()
  const set3 = harness.expectSet()

  switchOf(harness.react, 'disableWebTools').props.onClick()
  harness.react.flush()
  assert.equal(harness.remoteCalls.set.length, 1)
  assert.equal(privacyState(harness.react), 'saving')

  // 第一次 set 还没回来，再点 OpenViking：不能并发写，也不能立刻显示成功。
  switchOf(harness.react, 'disableOpenViking').props.onClick()
  harness.react.flush()
  assert.equal(harness.remoteCalls.set.length, 1, '在途时只能有一个 set 请求')
  assert.equal(harness.maxInFlightSet(), 1)
  assert.equal(privacyState(harness.react), 'saving')
  assert.equal(switchOf(harness.react, 'disableWebTools').props['aria-checked'], false)
  assert.equal(switchOf(harness.react, 'disableOpenViking').props['aria-checked'], false)

  // 第一次响应只确认了 web=true；desired 还有 open=true，应接着发第二次。
  set1.resolve(snapshot({ disableWebTools: true }))
  await settle()
  assert.equal(harness.remoteCalls.set.length, 2)
  assert.deepEqual(harness.remoteCalls.set[1], { sessionId: 's-race', disableOpenViking: true, disableWebTools: true })
  assert.equal(privacyState(harness.react), 'saving')
  assert.notEqual(statusOf(harness.react).props['data-status'], 'saved')
  assert.equal(switchOf(harness.react, 'disableWebTools').props['aria-checked'], true)
  assert.equal(switchOf(harness.react, 'disableOpenViking').props['aria-checked'], false)
  assert.equal(harness.blocks.current('s-race')?.reason, harness.en('privacyBlockSaving'))

  // 第二次在途时把 web 改回 false：仍然等第二次完成后再发最新意图。
  switchOf(harness.react, 'disableWebTools').props.onClick()
  harness.react.flush()
  assert.equal(harness.remoteCalls.set.length, 2)
  assert.equal(privacyState(harness.react), 'saving')

  set2.resolve(snapshot({ disableOpenViking: true, disableWebTools: true }))
  await settle()
  assert.equal(harness.remoteCalls.set.length, 3)
  assert.deepEqual(harness.remoteCalls.set[2], { sessionId: 's-race', disableOpenViking: true, disableWebTools: false })
  assert.equal(privacyState(harness.react), 'saving')
  assert.equal(switchOf(harness.react, 'disableWebTools').props['aria-checked'], true)
  assert.equal(switchOf(harness.react, 'disableOpenViking').props['aria-checked'], true)
  assert.equal(harness.blocks.current('s-race')?.reason, harness.en('privacyBlockSaving'))

  set3.resolve(snapshot({ disableOpenViking: true, disableWebTools: false }))
  await settle()
  assert.equal(harness.remoteCalls.set.length, 3)
  assert.equal(privacyState(harness.react), 'saved')
  assert.equal(statusOf(harness.react).props['data-status'], 'saved')
  assert.equal(switchOf(harness.react, 'disableOpenViking').props['aria-checked'], true)
  assert.equal(switchOf(harness.react, 'disableWebTools').props['aria-checked'], false)
  assert.equal(harness.maxInFlightSet(), 1)
  assert.equal(harness.blocks.current('s-race'), undefined)
}

// ── 7. 复用空白页/切换会话：重置新建选择，旧响应不能污染新会话 ───────────────
{
  const harness = createHarness()
  const get1 = harness.expectGet()
  const confirmOld = harness.expectConfirm()
  harness.mount('s-old')
  await settle()
  get1.resolve(snapshot())
  await settle()
  confirmOld.resolve(snapshot())
  await settle()
  const setOld = harness.expectSet()
  switchOf(harness.react, 'disableWebTools').props.onClick()
  harness.react.flush()
  assert.equal(privacyState(harness.react), 'saving')
  assert.equal(harness.blocks.current('s-old')?.reason, harness.en('privacyBlockSaving'))

  // 复用空白页切到新会话：旧阻塞清理，新会话从未确认状态重新读取。
  const getNew = harness.expectGet()
  const confirmNew = harness.expectConfirm()
  harness.react.setProps({ sessionId: 's-new-blank' })
  await settle()
  assert.equal(harness.blocks.current('s-old'), undefined)
  assert.deepEqual(harness.remoteCalls.get[1], { sessionId: 's-new-blank' })
  assert.equal(privacyState(harness.react), 'loading')
  assert.equal(switchOf(harness.react, 'disableWebTools').props['aria-checked'], false)
  assert.equal(switchOf(harness.react, 'disableWebTools').props.disabled, true)
  assert.equal(harness.blocks.current('s-new-blank')?.reason, harness.en('privacyBlockLoading'))

  // 旧会话迟到的成功响应必须被丢弃，不能把新会话显示为已保存或改选项。
  setOld.resolve(snapshot({ disableWebTools: true }))
  await settle()
  assert.equal(privacyState(harness.react), 'loading')
  assert.equal(switchOf(harness.react, 'disableWebTools').props['aria-checked'], false)
  assert.equal(harness.blocks.current('s-new-blank')?.reason, harness.en('privacyBlockLoading'))

  getNew.resolve(snapshot())
  await settle()
  assert.equal(harness.remoteCalls.confirm.length, 2)
  assert.deepEqual(harness.remoteCalls.confirm[1], { sessionId: 's-new-blank' })
  assert.equal(privacyState(harness.react), 'loading')
  assert.equal(harness.blocks.current('s-new-blank')?.reason, harness.en('privacyBlockLoading'))
  confirmNew.resolve(snapshot())
  await settle()
  assert.equal(privacyState(harness.react), 'ready')
  assert.equal(switchOf(harness.react, 'disableOpenViking').props['aria-checked'], false)
  assert.equal(switchOf(harness.react, 'disableWebTools').props['aria-checked'], false)
  assert.equal(harness.blocks.current('s-new-blank'), undefined)
  assert.equal(harness.remoteCalls.set.length, 1)

  // 新会话保存中卸载：清理自己设置的 block，迟到的响应不再处理。
  const setNew = harness.expectSet()
  switchOf(harness.react, 'disableOpenViking').props.onClick()
  harness.react.flush()
  assert.equal(harness.blocks.current('s-new-blank')?.reason, harness.en('privacyBlockSaving'))
  harness.react.unmount()
  assert.equal(harness.blocks.current('s-new-blank'), undefined)
  setNew.resolve(snapshot({ disableOpenViking: true }))
  await settle()
  assert.equal(harness.blocks.current('s-new-blank'), undefined)
  assert.equal(harness.blocks.listenerCount('s-new-blank'), 0)
  assert.equal(harness.blocks.listenerCount('s-old'), 0)
}

// ── 8. 已锁定会话：显示沿用策略但不可修改，也不阻塞正常发送 ──────────────────
{
  const harness = createHarness()
  const get1 = harness.expectGet()
  harness.mount('s-locked')
  await settle()
  // 直接返回业务对象（兼容不走 RemoteResult envelope 的直调替身）。
  get1.resolve({ disableOpenViking: true, disableWebTools: false, locked: true, memoryReady: true })
  await settle()
  assert.equal(privacyState(harness.react), 'locked')
  assert.equal(statusOf(harness.react).props['data-status'], 'locked')
  assert.equal(switchOf(harness.react, 'disableOpenViking').props.disabled, true)
  assert.equal(switchOf(harness.react, 'disableWebTools').props.disabled, true)
  assert.equal(switchOf(harness.react, 'disableOpenViking').props['aria-checked'], true)
  assert.equal(switchOf(harness.react, 'disableWebTools').props['aria-checked'], false)
  assert.equal(harness.blocks.current('s-locked'), undefined)
  assert.equal(harness.remoteCalls.confirm.length, 0, '已锁定快照无需 confirm')
  switchOf(harness.react, 'disableWebTools').props.onClick()
  switchOf(harness.react, 'disableOpenViking').props.onClick()
  harness.react.flush()
  assert.equal(harness.remoteCalls.set.length, 0)
  assert.equal(privacyState(harness.react), 'locked')
}

// ── 8b. confirm 返回权威快照：不覆盖另一标签页的更改；确认失败继续阻塞；锁定不当成功 ──
{
  // 另一标签页在 get 与 confirm 之间已改过开关：confirm 只原样确认，
  // 界面采用 confirm 返回的权威值，绝不发 set 把对方改动覆盖回旧值。
  const harness = createHarness()
  const get1 = harness.expectGet()
  const confirm1 = harness.expectConfirm()
  harness.mount('s-other-tab')
  await settle()
  get1.resolve(snapshot())
  await settle()
  assert.equal(privacyState(harness.react), 'loading')
  assert.equal(harness.blocks.current('s-other-tab')?.reason, harness.en('privacyBlockLoading'))
  confirm1.resolve(snapshot({ disableWebTools: true }))
  await settle()
  assert.deepEqual(harness.remoteCalls.confirm[0], { sessionId: 's-other-tab' })
  assert.equal(harness.remoteCalls.set.length, 0, '读取阶段不能写 set 覆盖另一标签页')
  assert.equal(privacyState(harness.react), 'ready')
  assert.equal(findAll(harness.react.tree(), node => node.props?.role === 'status').length, 0)
  assert.equal(privacyRoot(harness.react).props['data-not-applied'], 'false')
  assert.equal(switchOf(harness.react, 'disableWebTools').props['aria-checked'], true)
  assert.equal(switchOf(harness.react, 'disableOpenViking').props['aria-checked'], false)
  assert.equal(switchOf(harness.react, 'disableWebTools').props['data-pending'], 'false')
  assert.equal(harness.blocks.current('s-other-tab'), undefined)
}
{
  // confirm 返回已锁定快照：采用锁定状态与真实值，解除阻塞，但不标成已保存。
  const harness = createHarness()
  const get1 = harness.expectGet()
  const confirm1 = harness.expectConfirm()
  harness.mount('s-confirm-locked')
  await settle()
  get1.resolve(snapshot())
  await settle()
  confirm1.resolve(snapshot({ locked: true, disableOpenViking: true, disableWebTools: false }))
  await settle()
  assert.equal(privacyState(harness.react), 'locked')
  assert.equal(statusOf(harness.react).props['data-status'], 'locked')
  assert.equal(textOf(statusOf(harness.react)), harness.en('privacyLocked'))
  assert.notEqual(textOf(statusOf(harness.react)), harness.en('privacySaved'))
  assert.equal(privacyRoot(harness.react).props['data-not-applied'], 'false')
  assert.equal(switchOf(harness.react, 'disableOpenViking').props['aria-checked'], true)
  assert.equal(switchOf(harness.react, 'disableWebTools').props['aria-checked'], false)
  assert.equal(switchOf(harness.react, 'disableOpenViking').props.disabled, true)
  assert.equal(switchOf(harness.react, 'disableWebTools').props.disabled, true)
  assert.equal(harness.remoteCalls.set.length, 0)
  assert.equal(harness.blocks.current('s-confirm-locked'), undefined)
}
{
  // confirm 失败：Host 门禁未确认前不能视为就绪或解除阻塞，保留读取失败与重试。
  const harness = createHarness()
  const get1 = harness.expectGet()
  const confirm1 = harness.expectConfirm()
  harness.mount('s-confirm-fail')
  await settle()
  get1.resolve(snapshot())
  await settle()
  confirm1.reject(new Error('confirm offline'))
  await settle()
  assert.equal(privacyState(harness.react), 'load-error')
  assert.equal(statusOf(harness.react).props['data-status'], 'load-error')
  assert.equal(switchOf(harness.react, 'disableOpenViking').props.disabled, true)
  assert.equal(switchOf(harness.react, 'disableWebTools').props.disabled, true)
  assert.equal(harness.blocks.current('s-confirm-fail')?.reason, harness.en('privacyBlockLoadFailed'))
  assert.equal(harness.remoteCalls.set.length, 0)
  assert.equal(retryOf(harness.react).length, 1)
  assert.equal(privacyRoot(harness.react).props['data-not-applied'], 'false')
}

// ── 9. 不覆盖其他插件的 composer block；对方释放后才轮到自己 ─────────────────
{
  const harness = createHarness()
  harness.blocks.api.set('s-other', { reason: 'Other plugin is busy' })
  harness.blocks.history.length = 0
  const get1 = harness.expectGet()
  const confirm1 = harness.expectConfirm()
  harness.mount('s-other')
  await settle()
  assert.equal(harness.blocks.current('s-other')?.reason, 'Other plugin is busy', '读取期间不能覆盖其他插件的阻塞原因')
  assert.deepEqual(harness.blocks.history, [])
  get1.resolve(snapshot())
  await settle()
  assert.equal(harness.remoteCalls.confirm.length, 1)
  assert.equal(harness.blocks.current('s-other')?.reason, 'Other plugin is busy', '确认期间也不能覆盖其他插件的阻塞原因')
  assert.deepEqual(harness.blocks.history, [])
  confirm1.resolve(snapshot())
  await settle()
  assert.equal(harness.blocks.current('s-other')?.reason, 'Other plugin is busy', '就绪后也不能清掉其他插件的阻塞原因')
  assert.deepEqual(harness.blocks.history, [])

  const set1 = harness.expectSet()
  switchOf(harness.react, 'disableWebTools').props.onClick()
  harness.react.flush()
  assert.equal(privacyState(harness.react), 'saving')
  assert.equal(harness.blocks.current('s-other')?.reason, 'Other plugin is busy', '保存期间不能覆盖其他插件的阻塞原因')
  assert.deepEqual(harness.blocks.history, [], '对方持有时不调用 set')

  // 对方释放阻塞：仍处于保存中的我们应立即补上自己的阻塞，避免默认可发送。
  harness.blocks.api.set('s-other', undefined)
  assert.equal(harness.blocks.current('s-other')?.reason, harness.en('privacyBlockSaving'))
  assert.equal(harness.react.flush(), undefined)

  // 对方再次覆盖时我们不抢；卸载时只清自己的原因，不动对方的。
  harness.blocks.api.set('s-other', { reason: 'Other plugin took over' })
  harness.react.unmount()
  assert.equal(harness.blocks.current('s-other')?.reason, 'Other plugin took over')
  assert.equal(harness.blocks.listenerCount('s-other'), 0)

  // 仅自己持有阻塞时卸载要清掉。另开一个组件验证。
  const harness2 = createHarness()
  const get2 = harness2.expectGet()
  harness2.mount('s-clean')
  await settle()
  assert.equal(harness2.blocks.current('s-clean')?.reason, harness2.en('privacyBlockLoading'))
  harness2.react.unmount()
  assert.equal(harness2.blocks.current('s-clean'), undefined)
  assert.equal(harness2.blocks.listenerCount('s-clean'), 0)
  get2.resolve(snapshot())
  await settle()
  assert.equal(harness2.blocks.current('s-clean'), undefined)
  assert.equal(harness2.remoteCalls.confirm.length, 0, '已卸载/被替换的旧读取不得再发 confirm')
}

// ── 12. Remote 关联键：0.4 用冒号，保留 0.3 点号回退 ─────────────────────────
{
  const harness = createHarness()
  const main = harness.registered.find(row => row.options.name === 'main')
  assert.ok(main, '没有注册 main')
  const { call } = main.options.inject()
  assert.deepEqual(await call('state'), { toolTotal: 0 }, '新版 Remote 键应为 remote:toolbox')

  const get1 = harness.expectGet()
  const confirm1 = harness.expectConfirm()
  harness.mount('s-colon')
  await settle()
  assert.deepEqual(harness.remoteCalls.get, [{ sessionId: 's-colon' }], '新版 Remote 键应为 remote:toolboxPrivacy')
  get1.resolve(snapshot())
  await settle()
  confirm1.resolve(snapshot())
  await settle()
  assert.equal(harness.remoteCalls.confirm.length, 1)
}

{
  const harness = createHarness({ legacyRemoteKeys: true })
  const main = harness.registered.find(row => row.options.name === 'main')
  assert.ok(main, '没有注册 main')
  const { call } = main.options.inject()
  assert.deepEqual(await call('state'), { toolTotal: 0 }, 'DSH 0.3 仍应通过 remote.toolbox 调用面板')

  const get1 = harness.expectGet()
  const confirm1 = harness.expectConfirm()
  harness.mount('s-legacy')
  await settle()
  assert.deepEqual(harness.remoteCalls.get, [{ sessionId: 's-legacy' }], 'DSH 0.3 仍应通过 remote.toolboxPrivacy 读取开关')
  get1.resolve(snapshot())
  await settle()
  confirm1.resolve(snapshot())
  await settle()
  assert.equal(harness.remoteCalls.confirm.length, 1)
}

console.log('client switches: all assertions passed')
