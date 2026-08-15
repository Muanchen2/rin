// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Node `child_process` implementation of {@link SpawnFn} for standalone use.
 *
 * The core is spawn-agnostic; this adapter is what a plain Node host (the
 * future `rin` CLI, tests, scripts) wires into `GitBackend`. Output is
 * collected as UTF-8 text, capped per stream, and an optional timeout kills
 * the child instead of hanging the caller.
 *
 * @module rin/node-spawn
 */

import { spawn } from 'node:child_process'
import type { SpawnFn, SpawnResult } from './git-backend.ts'

/** Default per-stream capture cap (mirrors the core's own default). */
const DEFAULT_MAX_BYTES = 64 * 1024

/**
 * Create the default Node spawn adapter. Git is located through PATH; pass a
 * `gitBinary` at construction time of `GitBackend` when PATH is incomplete.
 */
export function createNodeSpawn(): SpawnFn {
  return (argv, cwd, options) =>
    new Promise<SpawnResult>((resolve, reject) => {
      const child = spawn(argv[0] ?? '', argv.slice(1), { cwd, windowsHide: true })
      const maxBytes = options?.maxBytes ?? DEFAULT_MAX_BYTES
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (chunk: Buffer) => {
        if (stdout.length < maxBytes) stdout += chunk.toString()
      })
      child.stderr.on('data', (chunk: Buffer) => {
        if (stderr.length < maxBytes) stderr += chunk.toString()
      })
      child.on('error', reject)
      child.on('close', code => resolve({ code, stdout, stderr }))
      if (options?.timeoutMs !== undefined) {
        const timer = setTimeout(() => child.kill(), options.timeoutMs)
        timer.unref()
      }
    })
}
