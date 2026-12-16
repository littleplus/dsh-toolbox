/**
 * Minimal but REAL DSH 0.3 host for integration verification.
 *
 * Real services:
 *   - `@deepseek-ai/cordis@4.2.0`     plugin/context/service runtime
 *   - `@deepseek-ai/dsh-tools@0.3.0-rc.1`               `ctx.tools` (ToolsService)
 *   - `@deepseek-ai/dsh-tool-registry-native@0.3.0-rc.1` the actual root registry
 *   - `@deepseek-ai/dsh-system-prompt@0.3.0-rc.1`        the real tool-schema provider
 *   - `@deepseek-ai/dsh-scope@0.3.0-rc.1`                `createScope` / `scopeTarget`
 *
 * Stubbed services (deliberately, and only these):
 *   - `sessionProjections` — `SystemPrompt[Service.init]` only calls
 *     `sessionProjections.register(definition)` and later `handle.stateOf(session)`.
 *     The harness never assembles a session-bound prompt, so a handle whose
 *     `stateOf()` returns `undefined` is enough. Session persistence has nothing
 *     to do with tool grouping.
 *
 * Nothing else is faked: registration goes through the real `ctx.tools`, the
 * root registry is the real `NativeToolRegistry`, and agent scopes are real
 * Cordis scopes minted by `createScope`.
 */

import { Context } from '@deepseek-ai/cordis'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createScope, scopeTarget } from '@deepseek-ai/dsh-scope'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolsService from '@deepseek-ai/dsh-tools'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'

import { fixtureTool, GLOBAL_TOOL_NAMES } from './tool-defs.mjs'

/** A projection handle stub: only `stateOf` is ever reached by the real code path we use. */
const sessionProjectionsStub = {
  async register() {
    return { stateOf: () => undefined }
  },
}

/**
 * Boot the host and register the five global tools.
 * @param {object} [options]
 * @param {string} [options.entryPath] plugin entry to mount, resolved against this
 *   file. Defaults to the real `../../../index.js`; the negative-control runner
 *   points it at a snapshot of the pre-fix source.
 * @returns {Promise<object>} host handle used by `run.mjs`.
 */
export async function createHost({ entryPath = '../../../index.js' } = {}) {
  const rootCtx = new Context()
  const dir = mkdtempSync(join(tmpdir(), 'toolbox-profile-'))
  const disposeProfile = rootCtx.provide('profileContext', { dir })

  // Stub only the unrelated projection service; everything tool-related stays real.
  const disposeProjections = rootCtx.provide('sessionProjections', sessionProjectionsStub)
  const systemPromptFiber = await rootCtx.plugin(SystemPrompt, {})
  const toolsFiber = await rootCtx.plugin(ToolsService)
  const nativeRootFiber = await rootCtx.plugin(NativeToolRegistry)

  /** @type {Map<string, () => void>} disposer per global tool name. */
  const globalToolDisposers = new Map()
  for (const name of GLOBAL_TOOL_NAMES) {
    globalToolDisposers.set(name, rootCtx.tools.register(fixtureTool(name)))
  }

  /** Names the model sees for one viewing scope, in registration order. */
  const namesFor = (scope) => rootCtx.tools.getAll(scope).map((tool) => tool.name)

  /** Names in the global (unscoped) view — restrictions are per scope and must not touch it. */
  const globalNames = () => rootCtx.tools.getAll().map((tool) => tool.name)

  /**
   * Mint a real agent scope. The agent object doubles as the `ScopeKey` (that is
   * what DSH does: `ctx.tools.getAll(agent)` / `execute({ agent })` take the
   * agent itself as the viewing scope).
   * @param {string} id agent id.
   * @param {object[]} [events] session log replayed by `session.snapshotEvents()`.
   */
  const createAgent = (id, events = []) => {
    const agent = {
      id,
      /** Session stub: only `snapshotEvents()` is read by the plugin's replay. */
      session: { id, header: {}, snapshotEvents: () => events },
      ctx: undefined,
    }
    const scope = createScope(rootCtx, agent)
    agent.ctx = scope.ctx
    agent.scope = scope
    return agent
  }

  /**
   * Deliver `agent/created` through the scoped carrier, exactly as the host does.
   * `serial` awaits the plugin's listener, whose return value is the mount
   * promise, so the scope is fully mounted when this resolves.
   * @param {object} agent target agent.
   * @param {'startup'|'resume'} [source] event source recorded in the payload.
   */
  const announceAgentCreated = async (agent, source = 'startup') => {
    await rootCtx.serial(scopeTarget(agent, agent), 'agent/created', { agent, source })
  }

  /** Deliver `agent/disposed`; the plugin uses it to drop its bookkeeping. */
  const announceAgentDisposed = async (agent) => {
    await rootCtx.serial(scopeTarget(agent, agent), 'agent/disposed', { agent })
  }

  /** Register one more global tool after the plugin mounted (dynamic MCP-like addition). */
  const registerGlobalTool = (name) => {
    const dispose = rootCtx.tools.register(fixtureTool(name))
    globalToolDisposers.set(name, dispose)
    return dispose
  }

  /** Mount the plugin under test (path is resolved against this module). */
  const mountToolbox = async (config) => {
    const module = await import(new URL(entryPath, import.meta.url).href)
    return rootCtx.plugin(module, config)
  }

  /** Read the plugin's own panel snapshot through its Remote service object. */
  const panelState = () => {
    const service = rootCtx.get('toolbox')
    if (service === undefined) throw new Error('service "toolbox" is not registered')
    return service.state()
  }

  /** Model-facing tool declarations the real SystemPrompt would send for a scope. */
  const promptToolNames = async (scope) => {
    const assembly = await rootCtx.systemPrompt.assemble({ scope })
    return assembly.tools.map((tool) => tool.name)
  }

  const dispose = async () => {
    for (const undo of [...globalToolDisposers.values()].reverse()) undo()
    globalToolDisposers.clear()
    await nativeRootFiber.dispose()
    await toolsFiber.dispose()
    await systemPromptFiber.dispose()
    await disposeProjections()
    await disposeProfile()
    rmSync(dir, { recursive: true, force: true })
  }

  return {
    rootCtx,
    systemPromptFiber,
    toolsFiber,
    nativeRootFiber,
    namesFor,
    globalNames,
    createAgent,
    announceAgentCreated,
    announceAgentDisposed,
    registerGlobalTool,
    mountToolbox,
    panelState,
    promptToolNames,
    dispose,
  }
}
