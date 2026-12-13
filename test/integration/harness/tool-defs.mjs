/**
 * Tool fixtures for the integration harness.
 *
 * Definitions follow the real DSH 0.3 `ToolDefinition` contract:
 * `name` / `description` / `parameters` (JSON Schema object with explicit
 * `additionalProperties`) / `output.schema` + `output.render` / `execute`.
 * The five names mirror the plugin README's example grouping so the regexes in
 * the test config claim them exactly as documented.
 */

/** Output declaration shared by every fixture: `{ ok: boolean }`. */
const OK_OUTPUT = {
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: { ok: { type: 'boolean' } },
    required: ['ok'],
  },
  render() {
    return [{ type: 'text', text: 'ok' }]
  },
}

/** Empty argument object; `additionalProperties` is required by the real validator. */
const NO_ARGS = { type: 'object', properties: {}, additionalProperties: false }

/**
 * Build one fixture tool.
 * @param {string} name tool name as registered in the global registry.
 * @returns {object} a real `ToolDefinition`.
 */
export function fixtureTool(name) {
  return {
    name,
    description: `Integration fixture tool ${name}.`,
    parameters: NO_ARGS,
    output: OK_OUTPUT,
    async execute() {
      return { ok: true }
    },
  }
}

/** The five global tools registered before the plugin mounts. */
export const GLOBAL_TOOL_NAMES = ['web_search', 'web_fetch', 'browser_open', 'todo_write', 'read']

/** Registered after mount to exercise the `tools/change` resync path. */
export const DYNAMIC_TOOL_NAME = 'web_extra'

/** Plugin config used by the harness (same shape as `cordis.patch.yml`'s row). */
export const TOOLBOX_CONFIG = [
  { id: 'web', tools_regex: '^web_', description: 'Web tools', status: 'request' },
  { id: 'browser', tools_regex: '^browser_', description: 'Browser tools', status: 'close' },
  { id: 'todo', tools_regex: '^todo_', description: 'Todo', status: 'open' },
]
