// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * SEA (single-executable) entry: CommonJS-compatible bootstrap for runCli.
 *
 * The SEA loader executes the blob's main through the CommonJS path on this
 * Node version, so the bundled entry must not use top-level await. This
 * wrapper is what `build-sea.mjs` bundles instead of cli.ts directly.
 *
 * @module rin/sea-entry
 */

import { runCli } from './cli.ts'

runCli().catch((error: unknown) => {
  process.stderr.write(`rin: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
})
