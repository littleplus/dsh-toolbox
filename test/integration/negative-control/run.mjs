/**
 * Negative control: run the SAME host against the PRE-FIX plugin source.
 *
 * Why this exists: a green run only means something if the assertions can go
 * red. The pre-fix plugin read tool names through `ctx.tools.schemas()`, which
 * DSH 0.3 removed, so every read threw and was swallowed into a warning; the
 * claim table stayed empty and nothing was hidden. This runner reproduces that
 * on the real 0.3 runtime and asserts the broken outcome, which is precisely
 * the outcome `run.mjs` checks (a) / (b) / (c) forbid.
 *
 * Usage: node negative-control/run.mjs [revision]   (default: HEAD)
 * Exit code 0 means "the old code is confirmed broken on 0.3", i.e. the
 * positive assertions are discriminating.
 */

import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { createHost } from '../harness/host.mjs'
import { GLOBAL_TOOL_NAMES, TOOLBOX_CONFIG } from '../harness/tool-defs.mjs'
import { SNAPSHOT_DIR, extractSnapshot } from './extract.mjs'

const entry = join(SNAPSHOT_DIR, 'index.js')
if (!existsSync(entry)) {
  console.log(`extracting pre-fix source into ${SNAPSHOT_DIR}`)
  extractSnapshot(process.argv[2] ?? 'HEAD')
}

const host = await createHost({ entryPath: pathToFileURL(entry).href })
const { rootCtx } = host

const toolboxFiber = await host.mountToolbox(TOOLBOX_CONFIG)
const agent = host.createAgent('agent-1')
await host.announceAgentCreated(agent)

const names = [...host.namesFor(agent)].sort()
const snapshot = host.panelState()
const leaked = ['browser_open', 'web_fetch', 'web_search'].filter((name) => names.includes(name))

console.log(`pre-fix agent view       : ${JSON.stringify(names)}`)
console.log(`pre-fix panel toolTotal  : ${snapshot.toolTotal}`)
console.log(`pre-fix panel warnings   : ${JSON.stringify(snapshot.warnings)}`)
console.log(`pre-fix web_fetch scoped : ${rootCtx.tools.get('web_fetch', agent) === undefined ? 'hidden' : 'visible'}`)

assert.ok(leaked.length > 0,
  `expected the pre-fix code to leak request/close tools into the agent view, but it hid ${JSON.stringify(leaked)} — if the plugin is fixed at this revision, pass an older revision instead`)
assert.equal(snapshot.toolTotal, 0, 'pre-fix panel must count zero global tools (schemas() is gone in 0.3)')
assert.ok(snapshot.warnings.length >= 1, 'pre-fix code must record the swallowed read failure as a warning')
assert.ok(snapshot.warnings.some((line) => line.includes('读取工具列表失败')), `warnings did not mention the read failure: ${JSON.stringify(snapshot.warnings)}`)
assert.notEqual(rootCtx.tools.get('web_fetch', agent), undefined, 'pre-fix code must not restrict anything')

console.log('\nCONFIRMED: on DSH 0.3 the pre-fix source hides nothing (agent sees every global tool),')
console.log('the panel reports toolTotal 0 and records "读取工具列表失败". These are exactly the')
console.log('conditions run.mjs assertions (a)/(b)/(c) reject, so the positive run is discriminating.')

await host.announceAgentDisposed(agent)
await agent.scope.dispose()
await toolboxFiber.dispose()
await host.dispose()

// Names kept in the message so a reader can compare with run.mjs' green output.
assert.deepEqual([...GLOBAL_TOOL_NAMES].sort(), ['browser_open', 'read', 'todo_write', 'web_fetch', 'web_search'])
process.exitCode = 0
