// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Rin memory core — public surface.
 *
 * Framework-free storage core for the `rin` CLI: a git-backed memory store
 * ({@link GitBackend}) driven by a spawn-injected function, the memory
 * semantics on top ({@link MemoryService}), and a plain-Node spawn adapter
 * ({@link createNodeSpawn}).
 *
 * @module rin
 */

export { GitBackend } from './git-backend.ts'
export type { GitResult, SpawnFn, SpawnOptions, SpawnResult } from './git-backend.ts'
export { createNodeSpawn } from './node-spawn.ts'
export { MemoryService, branchNameError } from './memory-service.ts'
export type {
  ChainContent,
  ChainStore,
  MemoryNode,
  MemoryScope,
  MemoryTimelineEntry,
  MemoryWriteResult,
  MergeConflict,
  MergeResult,
  SearchHit,
} from './types.ts'
