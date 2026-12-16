import assert from 'node:assert/strict'
import { scopeTarget } from '@deepseek-ai/dsh-scope'
import { createHost } from './harness/host.mjs'

const host = await createHost()
const fiber = await host.mountToolbox([])
try {
  const api = host.rootCtx.get('toolboxPrivacy')
  const first = host.createAgent('private')
  const second = host.createAgent('ordinary')
  await host.announceAgentCreated(first)
  await host.announceAgentCreated(second)
  const decision = { kind: 'enter', messages: [{ role: 'user', source: { kind: 'user' } }] }
  const enter = agent => host.rootCtx.waterfall(scopeTarget(agent, agent), 'agent/pre-step', { agent }, async () => decision)
  assert.deepEqual(await enter(second), { kind: 'reject' })
  assert.equal(api.get({ sessionId: second.session.id }).locked, false)
  api.confirm({ sessionId: second.session.id })
  assert.deepEqual(await enter(second), decision)
  const input = { sessionId: first.session.id, disableWebTools: true, disableOpenViking: false }
  assert.equal(api.set(input).locked, false)
  const tool = 'mcp__web_tools__new'
  host.registerGlobalTool(tool)
  assert.equal(host.namesFor(first).includes(tool), false)
  assert.equal(host.namesFor(second).includes(tool), true)
  assert.deepEqual(await enter(first), decision)
  assert.equal(api.get(input).locked, true)
  assert.throws(() => api.set(input))
  await host.announceAgentDisposed(first)
  const resumed = host.createAgent('private', [{ type: 'turn/start', data: { turn: 1 } }])
  await host.announceAgentCreated(resumed, 'resume')
  assert.equal(host.namesFor(resumed).includes(tool), false)
  assert.equal(api.get(input).locked, true)
  console.log('PASS Host Remote → first input → resume, late MCP and concurrent Agent')
} finally {
  await fiber.dispose()
  await host.dispose()
}
