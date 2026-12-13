/**
 * Extract the plugin source at a given git revision into `snapshot/`.
 *
 * The negative-control run needs the PRE-FIX source to prove that the
 * assertions in `run.mjs` actually discriminate: the pre-fix code called
 * `ctx.tools.schemas()`, which DSH 0.3 removed, so grouping silently did
 * nothing. Keeping the copy generated (and git-ignored) instead of vendored
 * avoids a second, stale copy of the plugin source in the repo.
 *
 * Usage: node extract.mjs [revision]   (default revision: HEAD)
 */

import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Plugin repo root: this file lives at <root>/test/integration/negative-control/. */
const PLUGIN_ROOT = fileURLToPath(new URL('../../../', import.meta.url))

/** Files copied from the revision (host half only, no client/locale needed). */
const FILES = ['index.js', 'lib/config.js', 'lib/tool-groups.js', 'lib/panel-service.js', 'lib/codec.js']

/** Where the frozen copy lands. */
export const SNAPSHOT_DIR = join(dirname(fileURLToPath(import.meta.url)), 'snapshot')

/**
 * Write the revision's files under `snapshot/`.
 * @param {string} [revision] git revision to read (default `HEAD`).
 * @returns {string} absolute path of the extracted `index.js`.
 */
export function extractSnapshot(revision = 'HEAD') {
  for (const relative of FILES) {
    const content = execFileSync('git', ['-C', PLUGIN_ROOT, 'show', `${revision}:${relative}`], {
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024,
    })
    const target = join(SNAPSHOT_DIR, relative)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, content, 'utf8')
  }
  return join(SNAPSHOT_DIR, 'index.js')
}

// `node extract.mjs` from this directory: print where the snapshot landed.
if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  const entry = extractSnapshot(process.argv[2] ?? 'HEAD')
  console.log(`snapshot written from ${process.argv[2] ?? 'HEAD'}: ${entry}`)
}
