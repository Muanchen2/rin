// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Shared command-context types for the `rin` CLI.
 *
 * Kept in a separate module so subcommand modules (e.g. script-cmd) can use
 * the context without a circular import with cli.ts.
 *
 * @module rin/cli-types
 */

import type { GitBackend } from './git-backend.ts'
import type { MemoryService } from './memory-service.ts'
import type { MemoryScope } from './types.ts'

/** Exit codes: 0 success, 1 runtime failure, 2 usage error. */
export const EXIT_FAILURE = 1
export const EXIT_USAGE = 2

/** Context handed to every command handler. */
export interface CommandContext {
  readonly service: MemoryService
  readonly git: GitBackend
  readonly json: boolean
  readonly scope: MemoryScope
  readonly explicitScope: boolean
  readonly options: Record<string, string>
  readonly flags: Set<string>
  /** The workspace directory the CLI runs in (process cwd). */
  readonly workspace: string
  /** Write success output (human text or JSON per the --json flag). */
  out(human: () => string, data: unknown): void
  /** The workspace argument for service calls (undefined for central). */
  workspaceOf(): string | undefined
  /** Report an error to stderr and stop the command (exit 1, or 2 for usage). */
  fail(message: string, code?: number): never
}
