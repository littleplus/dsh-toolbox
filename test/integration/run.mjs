/**
 * Integration verification for `@littleplus/dsh-toolbox` against a REAL DSH 0.3 runtime.
 *
 * Run with Node >= 20 (verified on 22.23.1 and 24.22.3):
 *   node run.mjs
 *
 * Every assertion uses `node:assert/strict`; a failure prints diagnostics and
 * exits non-zero. The host (and therefore the `tools` service, the native root
 * registry, the system-prompt tool provider, and agent scopes) is real — see
 * `harness/host.mjs` for the single unrelated stub.
 */

import assert from 'node:assert/strict'

import { createHost } from './harness/host.mjs'
import { DYNAMIC_TOOL_NAME, GLOBAL_TOOL_NAMES, TOOLBOX_CONFIG } from './harness/tool-defs.mjs'

/** Collected outcomes, printed as a table at the end and quoted in RESULT.md. */
const results = []
/** Facts worth recording even on success. */
const facts = []

const info = (message) => {
  facts.push(message)
  console.log(`INFO  ${message}`)
}

/**
 * Run one assertion group, recording the outcome instead of aborting the run.
 * @param {string} name assertion id passed to the report.
 * @param {() => Promise<any>|any} body assertion body; may return evidence.
 */
const check = async (name, body) => {
  try {
    const evidence = await body()
    results.push({ name, ok: true, evidence })
    console.log(`PASS  ${name}${evidence === undefined ? '' : ` -> ${format(evidence)}`}`)
  } catch (error) {
    results.push({ name, ok: false, error })
    console.log(`FAIL  ${name}`)
    console.log(indent(error instanceof Error ? error.stack ?? error.message : String(error)))
  }
}

const format = (value) => {
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

const indent = (text) => String(text).split('\n').map((line) => `      ${line}`).join('\n')

/** Sorted name set, the unit every view comparison uses. */
const sorted = (names) => [...names].sort()

async function main() {
  info(`node ${process.version}`)

  const host = await createHost()
  const { rootCtx } = host

  info(`after boot, global view = ${format(sorted(host.globalNames()))}`)
  assert.deepEqual(sorted(host.globalNames()), sorted(GLOBAL_TOOL_NAMES), 'boot must expose exactly the five fixture tools')

  // Mount the plugin under test through real Cordis, exactly as the loader does.
  const toolboxFiber = await host.mountToolbox(TOOLBOX_CONFIG)
  info('plugin mounted (rootCtx.plugin returned an awaited fiber)')

  // One agent scope, announced the way the host announces it.
  const agent = host.createAgent('agent-1')
  await host.announceAgentCreated(agent)
  info('agent/created delivered through scopeTarget carrier; listener promise awaited by ctx.serial()')

  const panel = () => host.panelState()

  // ---------------------------------------------------------------- (a) agent view
  await check('a. agent view hides request/close groups, keeps open', () => {
    const names = sorted(host.namesFor(agent))
    const snapshot = panel()
    assert.deepEqual(names, ['read', 'todo_write', 'web'], `agent view was ${format(names)}`)
    assert.deepEqual(snapshot.warnings, [], `plugin recorded warnings: ${format(snapshot.warnings)}`)
    // The hiding is a registry restriction, not a display filter: the same lookup
    // through the agent scope returns nothing while the unscoped lookup returns it.
    assert.equal(rootCtx.tools.get('web_fetch', agent), undefined, 'web_fetch must be restricted for this agent')
    assert.equal(rootCtx.tools.get('browser_open', agent), undefined, 'browser_open must be restricted for this agent')
    assert.notEqual(rootCtx.tools.get('web_fetch'), undefined, 'web_fetch must stay registered globally')
    assert.notEqual(rootCtx.tools.get('browser_open'), undefined, 'browser_open must stay registered globally')
    return names
  })

  // ---------------------------------------------------------------- (b) global view
  await check('b. global view (tools.getAll() without scope) still has all 5', () => {
    const names = sorted(rootCtx.tools.getAll().map((tool) => tool.name))
    assert.deepEqual(names, sorted(GLOBAL_TOOL_NAMES), `global view was ${format(names)}`)
    return names
  })

  // -------------------------------------------------- (b2) real prompt declarations
  await check('b2. real SystemPrompt assembly declares the same tools the agent can call', async () => {
    const names = sorted(await host.promptToolNames(agent))
    assert.deepEqual(names, ['read', 'todo_write', 'web'], `prompt declared ${format(names)}`)
    return names
  })

  // ---------------------------------------------------------------- (c) panel snapshot
  await check('c. panel snapshot: no warnings, toolTotal 5, correct claims', () => {
    const snapshot = panel()
    assert.deepEqual(snapshot.warnings, [], `warnings: ${format(snapshot.warnings)}`)
    assert.deepEqual(snapshot.errors, [], `config errors: ${format(snapshot.errors)}`)
    assert.equal(snapshot.toolTotal, 5, `toolTotal was ${snapshot.toolTotal}`)
    const byId = Object.fromEntries(snapshot.groups.map((group) => [group.id, group]))
    assert.deepEqual(sorted(byId.web.matched), ['web_fetch', 'web_search'], `web.matched=${format(byId.web.matched)}`)
    assert.deepEqual(sorted(byId.browser.matched), ['browser_open'], `browser.matched=${format(byId.browser.matched)}`)
    assert.deepEqual(sorted(byId.todo.matched), ['todo_write'], `todo.matched=${format(byId.todo.matched)}`)
    assert.equal(byId.web.shadowed, 0, `web.shadowed=${byId.web.shadowed}`)
    assert.equal(byId.web.tool, 'web', 'request group must expose an entry tool named after its id')
    assert.equal(byId.browser.tool, null, 'close group must not expose an entry tool')
    const states = Object.fromEntries(snapshot.tools.map((tool) => [tool.name, `${tool.state}:${tool.group}`]))
    assert.deepEqual(states, {
      browser_open: 'hidden:browser',
      read: 'active:null',
      todo_write: 'active:todo',
      web_fetch: 'ondemand:web',
      web_search: 'ondemand:web',
    }, `tool states=${format(states)}`)
    // `preview()` computes claims against the same real global view. A candidate
    // appended at the end loses the two `web_*` names to the earlier `web` group.
    const preview = rootCtx.get('toolbox').preview({ tools_regex: '^web_', id: '', previousId: '' })
    assert.deepEqual(preview.matches, [], `preview.matches=${format(preview.matches)}`)
    assert.equal(preview.shadowed, 2, `preview.shadowed=${preview.shadowed}`)
    assert.equal(preview.error, null)
    // No configEditor is composed here, so the write methods are intentionally untested.
    assert.equal(snapshot.editable, false, 'snapshot must report non-editable without a configEditor')
    return {
      toolTotal: snapshot.toolTotal,
      hidden: snapshot.hidden,
      onDemand: snapshot.onDemand,
      agents: snapshot.agents,
      matched: Object.fromEntries(snapshot.groups.map((group) => [group.id, group.matched])),
      states,
      preview,
    }
  })

  // ---------------------------------------------------------- (d) calling the entry tool
  let revealCall
  await check('d. calling the "web" entry tool reveals its group for this agent only', async () => {
    const batch = await rootCtx.tools.execute({
      calls: [{ type: 'tool-call', id: 'call-1', name: 'web', arguments: '{}' }],
      signal: new AbortController().signal,
      agent,
    })
    assert.equal(batch.results.length, 1, `batch returned ${batch.results.length} results`)
    const [outcome] = batch.results
    assert.equal(outcome.callId, 'call-1')
    assert.equal(outcome.result.isError, false, `call failed: ${format(outcome.result.error)}`)
    revealCall = outcome.result.value
    assert.deepEqual(sorted(revealCall.tools), ['web_fetch', 'web_search'], `entry tool listed ${format(revealCall.tools)}`)
    assert.equal(revealCall.group, 'web')

    const names = sorted(host.namesFor(agent))
    assert.deepEqual(names, ['read', 'todo_write', 'web', 'web_fetch', 'web_search'], `agent view after reveal was ${format(names)}`)
    assert.ok(!names.some((name) => name.startsWith('browser_')), 'close group must stay hidden')
    // The content is the rendered model-facing text, not the raw value.
    assert.deepEqual(outcome.result.content, [{
      type: 'text',
      text: 'Group "web" is now available (2 tools): web_fetch, web_search.',
    }])
    return { value: revealCall, content: outcome.result.content }
  })

  // -------------------------------------------------- (d2) reveal is per agent
  await check('d2. the reveal belongs to one agent only', async () => {
    const other = host.createAgent('agent-2')
    try {
      await host.announceAgentCreated(other)
      const names = sorted(host.namesFor(other))
      assert.deepEqual(names, ['read', 'todo_write', 'web'], `second agent view was ${format(names)}`)
      assert.equal(rootCtx.tools.get('web_fetch', other), undefined, 'second agent must not inherit the reveal')
      return { secondAgent: names }
    } finally {
      await host.announceAgentDisposed(other)
      await other.scope.dispose()
    }
  })
  await check('d2b. agent/disposed drops the controller bookkeeping', () => {
    const snapshot = panel()
    assert.equal(snapshot.agents, 1, `controller still tracks ${snapshot.agents} agents`)
    assert.deepEqual(snapshot.warnings, [], `warnings: ${format(snapshot.warnings)}`)
    return { agents: snapshot.agents }
  })

  // ------------------------------------- (d3) resume/fork replays the session log
  await check('d3. a session log with a "web" tool/call mounts already revealed', async () => {
    // Real DSH 0.3 `tool/call` payload shape (see dsh-tools/src/batch.ts BatchSettlement.start).
    const events = [{ type: 'tool/call', data: { turn: 1, step: 1, callId: 'call-0', name: 'web', arguments: '{}' } }]
    const resumed = host.createAgent('agent-resumed', events)
    try {
      await host.announceAgentCreated(resumed, 'resume')
      const names = sorted(host.namesFor(resumed))
      assert.deepEqual(names, ['read', 'todo_write', 'web', 'web_fetch', 'web_search'], `resumed view was ${format(names)}`)
      assert.ok(!names.some((name) => name.startsWith('browser_')), 'close group must stay hidden on resume')
      return { resumed: names }
    } finally {
      await host.announceAgentDisposed(resumed)
      await resumed.scope.dispose()
    }
  })

  // ------------------------------------------------ (e) dynamically added global tool
  await check('e. a tool registered after mount joins the group on the tools/change resync', async () => {
    let changes = 0
    const stopCounting = rootCtx.on('tools/change', () => { changes += 1 })
    try {
      host.registerGlobalTool(DYNAMIC_TOOL_NAME)
    } finally {
      stopCounting()
    }
    assert.ok(changes >= 1, `register() emitted tools/change ${changes} times`)

    const names = sorted(host.namesFor(agent))
    assert.deepEqual(names, ['read', 'todo_write', 'web', 'web_extra', 'web_fetch', 'web_search'], `agent view was ${format(names)}`)
    assert.ok(!names.includes('browser_open'), 'browser_open must stay hidden after the resync')

    const snapshot = panel()
    assert.equal(snapshot.toolTotal, 6, `toolTotal was ${snapshot.toolTotal}`)
    const web = snapshot.groups.find((group) => group.id === 'web')
    assert.deepEqual(sorted(web.matched), ['web_extra', 'web_fetch', 'web_search'], `web.matched=${format(web.matched)}`)
    assert.deepEqual(snapshot.warnings, [], `warnings: ${format(snapshot.warnings)}`)

    // The entry tool reports the same claim table on its next call.
    const batch = await rootCtx.tools.execute({
      calls: [{ type: 'tool-call', id: 'call-2', name: 'web', arguments: '{}' }],
      signal: new AbortController().signal,
      agent,
    })
    const [outcome] = batch.results
    assert.equal(outcome.result.isError, false, `call failed: ${format(outcome.result.error)}`)
    assert.deepEqual(sorted(outcome.result.value.tools), ['web_extra', 'web_fetch', 'web_search'], `entry tool listed ${format(outcome.result.value.tools)}`)
    return { changes, agentView: names, webMatched: web.matched, secondCall: outcome.result.value }
  })

  // ------------------------------------------------ (f) teardown: scope then plugin
  await check('f. disposing the agent scope and the plugin leaves the global registry intact', async () => {
    await agent.scope.dispose()
    const afterScope = sorted(rootCtx.tools.getAll().map((tool) => tool.name))
    assert.deepEqual(afterScope, sorted([...GLOBAL_TOOL_NAMES, DYNAMIC_TOOL_NAME]), `global view was ${format(afterScope)}`)
    // Everything the plugin registered for that agent belonged to the scope.
    assert.equal(rootCtx.tools.get('web'), undefined, 'agent-scoped entry tool must be gone with the scope')

    await toolboxFiber.dispose()
    const afterPlugin = sorted(rootCtx.tools.getAll().map((tool) => tool.name))
    assert.deepEqual(afterPlugin, sorted([...GLOBAL_TOOL_NAMES, DYNAMIC_TOOL_NAME]), `global view was ${format(afterPlugin)}`)
    assert.equal(rootCtx.get('toolbox'), undefined, 'the toolbox Remote service must be gone after unload')
    return { afterScope, afterPlugin }
  })

  // ---------------------------------------------------------------- report
  const failed = results.filter((entry) => !entry.ok)
  console.log('')
  console.log(`SUMMARY ${results.length - failed.length}/${results.length} checks passed`)
  for (const entry of results) console.log(`  ${entry.ok ? 'PASS' : 'FAIL'}  ${entry.name}`)
  if (failed.length > 0) {
    console.log('\nDiagnostics for failures:')
    for (const entry of failed) {
      console.log(`\n${entry.name}`)
      console.log(indent(entry.error instanceof Error ? entry.error.stack ?? entry.error.message : String(entry.error)))
    }
  }

  // Diagnostic dump on failure: makes a red run actionable without a debugger.
  if (failed.length > 0) {
    try {
      console.log('\nPanel snapshot at end of run:')
      console.log(JSON.stringify(panel(), null, 2))
    } catch (error) {
      console.log(`(panel unavailable: ${error instanceof Error ? error.message : String(error)})`)
    }
    try {
      console.log(`\nGlobal tools at end of run: ${format(sorted(rootCtx.tools.getAll().map((tool) => tool.name)))}`)
    } catch (error) {
      console.log(`(global view unavailable: ${error instanceof Error ? error.message : String(error)})`)
    }
  }

  try {
    await host.dispose()
  } catch (error) {
    console.log(`\n(host teardown failed: ${error instanceof Error ? error.message : String(error)})`)
  }

  process.exitCode = failed.length === 0 ? 0 : 1
}

main().catch((error) => {
  console.log('\nHARNESS CRASH (host could not be built or the run aborted):')
  console.log(error instanceof Error ? error.stack ?? error.message : String(error))
  process.exitCode = 1
})
