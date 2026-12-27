import assert from 'node:assert/strict'
import { MANIFEST } from '../lib/privacy-service.js'

const methods = MANIFEST.invocations.filter(i => i.namespace === 'toolboxPrivacy')
assert.deepEqual(methods.map(i => i.method), ['get', 'set', 'confirm'])
const parse = methods[1].parameters[0].codec.create().parse
const input = { sessionId: 'a', disableWebTools: true, disableOpenViking: true }
assert.deepEqual(parse(input), input)
assert.throws(() => parse({ ...input, disableWebTools: 'false' }))
assert.throws(() => parse({ ...input, sessionId: '' }))

const { createPrivacyService, lockOnInput } = await import('../lib/privacy-service.js')
let ready = false, synced = 0
let state = { locked: false, disableOpenViking: false, disableWebTools: false }
const policies = {
  get: () => state,
  set(id, flags) { assert.equal(id, 'a'); state = { ...state, ...flags }; return state },
  lock() { state.locked = true; return state },
}
const api = createPrivacyService(policies, () => ready, () => synced++)
assert.equal(api.typertRemote.service, api)
assert.throws(() => api.set(input), /OpenViking/)
assert.equal(api.set({ ...input, disableOpenViking: false }).disableWebTools, true)
ready = true
assert.equal(api.set(input).disableOpenViking, true)
assert.equal(synced, 2)
const step = lockOnInput(policies)
const payload = { agent: { session: { id: 'a' } } }
const decision = { kind: 'enter', messages: [] }
assert.equal(await step(payload, () => decision), decision)
assert.equal(state.locked, false)
decision.messages.push({ role: 'user', source: { kind: 'user' } })
await step(payload, () => decision)
assert.equal(api.get(input).locked, true)
assert.throws(() => api.set(input))
const confirmed = new Set()
state.locked = false
const gatedStep = lockOnInput(policies, confirmed)
assert.deepEqual(await gatedStep(payload, () => decision), { kind: 'reject' })
const gatedApi = createPrivacyService(policies, () => true, () => {}, confirmed)
assert.equal(gatedApi.confirm(input).disableOpenViking, true)
assert.equal(await gatedStep(payload, () => decision), decision)
let syntheticLocked = false
const synthetic = lockOnInput({ lock() { syntheticLocked = true } })
const wake = { kind: 'enter', messages: [{ role: 'user', source: { kind: 'time-context' } }] }
await synthetic(payload, () => wake)
assert.equal(syntheticLocked, true, 'a synthetic wake must also lock before inference')
// DSH 0.4 的 pre-step 会追加 runtime-context；它会进入推理，因此同样必须在推理前锁定。
syntheticLocked = false
const runtimeWake = { kind: 'enter', messages: [{ role: 'user', source: { kind: 'runtime-context' } }] }
await synthetic(payload, () => runtimeWake)
assert.equal(syntheticLocked, true, 'a runtime-context step must also lock before inference')
const diskFailure = lockOnInput({ lock() { throw new Error('disk unavailable') } })
await assert.rejects(diskFailure(payload, () => wake), /disk unavailable/)
const { canTakeOver } = await import('../lib/privacy-service.js')
const official = { options: { name: '@openviking/dsh-memory-plugin' }, disabled: false }
assert.equal(canTakeOver({ get: () => undefined }), false)
const host = { get: () => ({ entries: () => [official] }) }
assert.equal(canTakeOver(host), false)
official.disabled = true
assert.equal(canTakeOver(host), true)
console.log('privacy remote and first user input passed')
