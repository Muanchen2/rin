// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Git-backed store for Rin memory — core, framework-free.
 *
 * A memory store is a directory kept under git. Git supplies exactly what a
 * project-experience memory needs and skills do not: a recorded, revertable
 * change history (each write is a commit), branches for strategy variants and
 * research forks, and subtree sharing for cross-session shared knowledge. This
 * backend has no notion of memory semantics; the memory service layers
 * memory-node structure and timeline on top of these git primitives.
 *
 * The only runtime hook is a {@link SpawnFn}: how git is spawned is injected
 * via the constructor, so the core carries no framework dependency. A harness
 * host wires its confined subprocess runtime here; standalone Node uses
 * {@link createNodeSpawn}.
 *
 * @module rin/git-backend
 */

import { existsSync } from 'node:fs'
import { mkdir, stat } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

import { extractEmbeddedGit } from './embedded-git.ts'

/**
 * Resolve the git executable to use, in priority order:
 *   1. `$RIN_GIT` — explicit override (absolute path to git.exe).
 *   2. `<exe-dir>/git/cmd/git.exe` — a portable git folder next to the exe
 *      (the pre-self-extract distribution layout).
 *   3. The embedded portable git carried inside the exe itself (extracted to
 *      the OS temp dir on first use) — the single-file layout.
 *   4. `undefined` — fall back to `git` on PATH.
 *
 * The bundled-git probes only fire when the running executable is actually
 * named `rin.exe`; during development (node src/cli.ts) they are skipped so a
 * random node.exe's directory is never consulted.
 */
export async function resolveGitBinary(): Promise<string | undefined> {
  const explicit = process.env.RIN_GIT
  if (explicit !== undefined && explicit !== '') return explicit
  if (basename(process.execPath).toLowerCase() === 'rin.exe') {
    const exeDir = dirname(process.execPath)
    const beside = join(exeDir, 'git', 'cmd', 'git.exe')
    if (existsSync(beside)) return beside
    const embedded = await extractEmbeddedGit(process.execPath)
    if (embedded !== undefined) return embedded
  }
  return undefined
}

/** Buffer cap for collected git output — commit/log output is small. */
const MAX_OUTPUT_BYTES = 64 * 1024

/** How many times a git call colliding on `index.lock` is retried, with backoff. */
const INDEX_LOCK_RETRIES = 3

/** One captured subprocess invocation result. */
export interface SpawnResult {
  readonly code: number | null
  readonly stdout: string
  readonly stderr: string
}

/** Options for one subprocess invocation. */
export interface SpawnOptions {
  /** Cap on collected bytes per stream (default 64 KiB). */
  readonly maxBytes?: number
  /** Kill the process after this many milliseconds. */
  readonly timeoutMs?: number
}

/**
 * The single runtime hook `GitBackend` needs: run an argv vector in a working
 * directory and collect bounded output. Implementations decide how git is
 * located, whether the process is confined, and what happens on timeout.
 */
export type SpawnFn = (
  argv: readonly string[],
  cwd: string,
  options?: SpawnOptions,
) => Promise<SpawnResult>

/**
 * One captured git invocation result.
 * @param code - process exit code (null only for a signal kill).
 * @param stdout - collected stdout tail.
 * @param stderr - collected stderr tail.
 */
export interface GitResult {
  readonly code: number | null
  readonly stdout: string
  readonly stderr: string
}

/**
 * Backend that runs git in a store directory through an injected spawn
 * function. All git command knowledge (flag order, identity injection,
 * retries) lives here; the spawn function stays a dumb executer.
 *
 * @param spawnFn - runs one argv vector and collects bounded output.
 * @param gitBinary - the git executable to invoke (default `git`, resolved via
 *   PATH; pass an absolute path when the host environment has no git on PATH).
 */
export class GitBackend {
  private readonly spawnFn: SpawnFn
  private readonly gitBinary: string

  constructor(spawnFn: SpawnFn, gitBinary: string = 'git') {
    this.spawnFn = spawnFn
    this.gitBinary = gitBinary
  }

  /**
   * Ensure a directory exists as its own git repository, initializing it if
   * needed. The store must own its repository: probing "am I inside a work
   * tree" would answer true for a store nested inside an unrelated repository
   * and silently route every git operation at the outer repo.
   * @param dir - the memory store directory.
   */
  async ensureRepo(dir: string): Promise<void> {
    await mkdir(dir, { recursive: true })
    let owned = false
    try {
      owned = (await stat(join(dir, '.git'))).isDirectory()
    } catch {
      // no .git yet: the store is not a repository
    }
    if (!owned) await this.git(dir, ['init'])
  }

  /**
   * Whether the store has at least one commit yet.
   * @param dir - the memory store directory.
   * @returns true when HEAD resolves, false when there are no commits.
   */
  async hasCommits(dir: string): Promise<boolean> {
    const result = await this.git(dir, ['rev-parse', 'HEAD'])
    return result.code === 0 && result.stdout.trim() !== ''
  }

  /**
   * Read a file's current content from the working tree.
   * @param dir - the memory store directory.
   * @param relPath - store-relative path.
   * @returns the file content, or undefined when absent.
   */
  async readFile(dir: string, relPath: string): Promise<string | undefined> {
    const statResult = await this.git(dir, ['cat-file', '-e', `HEAD:${relPath}`])
    if (statResult.code !== 0) return undefined
    const result = await this.git(dir, ['show', `HEAD:${relPath}`])
    return result.code === 0 ? result.stdout : undefined
  }

  /**
   * Commit a working-tree change for one memory node.
   * @param dir - the memory store directory.
   * @param commitMessage - the commit message (the timeline note).
   * @returns the new HEAD revision, or undefined when nothing was staged.
   */
  async commit(dir: string, commitMessage: string): Promise<string | undefined> {
    const debug = process.env.RIN_LOCK_DEBUG === '1'
    const staged = await this.git(dir, ['add', '-A'])
    if (debug) console.error(`[commit] pid=${process.pid} add code=${staged.code} out=${JSON.stringify(staged.stdout)} err=${JSON.stringify(staged.stderr)}`)
    if (staged.code !== 0) throw new Error(`memory git add failed: ${staged.stderr}`)
    const changed = await this.git(dir, ['status', '--porcelain'])
    if (debug) console.error(`[commit] pid=${process.pid} status out=${JSON.stringify(changed.stdout)}`)
    if (changed.stdout.trim() === '') return undefined
    const committed = await this.git(dir, ['-c', 'user.name=rin', '-c', 'user.email=rin@localhost', 'commit', '-q', '-m', commitMessage])
    if (debug) console.error(`[commit] pid=${process.pid} commit code=${committed.code} out=${JSON.stringify(committed.stdout)} err=${JSON.stringify(committed.stderr)}`)
    if (committed.code !== 0) {
      throw new Error(`memory git commit failed (exit ${committed.code}): out=${JSON.stringify(committed.stdout.trim())} err=${JSON.stringify(committed.stderr.trim())}`)
    }
    const rev = await this.git(dir, ['rev-parse', 'HEAD'])
    return rev.stdout.trim() || undefined
  }

  /**
   * Read the full change history of one store-relative file, newest first.
   *
   * The format uses NUL as the field separator (`%H%x00%cI%x00%s%x00`) so a
   * commit message containing newlines cannot break record parsing; each
   * commit contributes exactly three fields: hash, ISO-8601 commit date,
   * subject.
   * @param dir - the memory store directory.
   * @param relPath - store-relative path to trace.
   * @returns one entry per commit that touched the file, newest first; empty
   *   when the file has no history.
   */
  async logFile(dir: string, relPath: string): Promise<Array<{ revision: string; at: string; message: string }>> {
    // `--follow` keeps the trace across renames, so a memory moved into a
    // hierarchy directory keeps its pre-move history.
    const result = await this.git(dir, ['log', '--follow', '--format=%H%x00%cI%x00%s%x00', '--', relPath])
    return this.parseLog(result)
  }

  /**
   * Read the complete commit history of a store, newest first — the
   * repository-level counterpart of {@link logFile}.
   * @param dir - the memory store directory.
   * @returns one entry per commit; empty when the store has no commits.
   */
  async logAll(dir: string): Promise<Array<{ revision: string; at: string; message: string }>> {
    const result = await this.git(dir, ['log', '--format=%H%x00%cI%x00%s%x00'])
    return this.parseLog(result)
  }

  /**
   * The unified diff of one store-relative file between two revisions.
   * @param dir - the memory store directory.
   * @param relPath - store-relative path.
   * @param fromRev - the older revision.
   * @param toRev - the newer revision.
   * @returns the diff text, or undefined when git reports no diff.
   */
  async diffFile(dir: string, relPath: string, fromRev: string, toRev: string): Promise<string | undefined> {
    const result = await this.git(dir, ['diff', `${fromRev}..${toRev}`, '--', relPath])
    return result.code === 0 ? result.stdout : undefined
  }

  /**
   * Parse a `%H%x00%cI%x00%s%x00` log output into entries, newest first.
   *
   * Git emits one record per line with a trailing newline, so records are
   * split on `\n` first and NUL fields within each line; this keeps the
   * newline separator out of the first hash of every record after the first.
   */
  private parseLog(result: GitResult): Array<{ revision: string; at: string; message: string }> {
    if (result.code !== 0 || result.stdout === '') return []
    const entries: Array<{ revision: string; at: string; message: string }> = []
    for (const line of result.stdout.split('\n')) {
      const clean = line.endsWith('\r') ? line.slice(0, -1) : line
      if (clean === '') continue
      const fields = clean.split('\0')
      const revision = fields[0]
      const at = fields[1]
      const message = fields[2]
      if (revision !== undefined && at !== undefined && message !== undefined) {
        entries.push({ revision, at, message })
      }
    }
    return entries
  }

  /**
   * Create a branch from the current HEAD and switch to it.
   * @param dir - the memory store directory.
   * @param name - the new branch name.
   */
  async createBranch(dir: string, name: string): Promise<void> {
    const result = await this.git(dir, ['checkout', '-b', name])
    if (result.code !== 0) throw new Error(`memory git branch failed: ${result.stderr}`)
  }

  /**
   * Switch to an existing branch.
   * @param dir - the memory store directory.
   * @param name - the branch name.
   */
  async checkoutBranch(dir: string, name: string): Promise<void> {
    const result = await this.git(dir, ['checkout', name])
    if (result.code !== 0) throw new Error(`memory git checkout failed: ${result.stderr}`)
  }

  /**
   * The current branch name.
   * @param dir - the memory store directory.
   * @returns the branch name, or undefined on a detached/unborn HEAD.
   */
  async currentBranch(dir: string): Promise<string | undefined> {
    const result = await this.git(dir, ['branch', '--show-current'])
    const name = result.stdout.trim()
    return name === '' ? undefined : name
  }

  /** Every branch name, sorted. */
  async listBranches(dir: string): Promise<string[]> {
    const result = await this.git(dir, ['branch', '--format=%(refname:short)'])
    return result.stdout.split('\n').map(line => line.trim()).filter(line => line !== '').sort()
  }

  /** The current HEAD commit hash, or undefined for an unborn HEAD. */
  async revParseHead(dir: string): Promise<string | undefined> {
    const result = await this.git(dir, ['rev-parse', 'HEAD'])
    return result.code === 0 ? result.stdout.trim() || undefined : undefined
  }

  /**
   * Start a merge of `from` into the current branch without committing.
   * Identity is inlined like {@link commit}: stores never carry global git
   * config, and merge still requires a committer identity. An optional
   * conflict strategy makes git resolve conflicts in favor of the current
   * branch (`ours`) or the merged branch (`theirs`) instead of failing.
   * @param dir - the memory store directory.
   * @param from - the branch to merge in.
   * @param strategy - conflict resolution strategy, when given.
   * @returns whether the merge is clean (no conflicts).
   */
  async startMerge(dir: string, from: string, strategy?: 'ours' | 'theirs'): Promise<boolean> {
    const args = [
      '-c', 'user.name=rin', '-c', 'user.email=rin@localhost',
      'merge', '--no-commit', '--no-ff',
      ...strategy === undefined ? [] : ['-X', strategy],
      from,
    ]
    const result = await this.git(dir, args)
    return result.code === 0
  }

  /**
   * Store-relative paths of files with merge conflicts (empty when none).
   */
  async conflictedFiles(dir: string): Promise<string[]> {
    const result = await this.git(dir, ['diff', '--name-only', '--diff-filter=U'])
    return result.stdout.split('\n').map(line => line.trim()).filter(line => line !== '')
  }

  /** Store-relative paths changed between two revisions. */
  async diffFiles(dir: string, fromRev: string, toRev: string): Promise<string[]> {
    const result = await this.git(dir, ['diff', '--name-only', `${fromRev}..${toRev}`])
    return result.stdout.split('\n').map(line => line.trim()).filter(line => line !== '')
  }

  /** Abort an in-progress merge, restoring the pre-merge working tree. */
  async abortMerge(dir: string): Promise<void> {
    await this.git(dir, ['merge', '--abort'])
  }

  /**
   * Read one file as of a revision/branch.
   * @param dir - the memory store directory.
   * @param rev - a revision or branch name.
   * @param relPath - store-relative path.
   * @returns the content, or undefined when absent at that revision.
   */
  async showFile(dir: string, rev: string, relPath: string): Promise<string | undefined> {
    const result = await this.git(dir, ['show', `${rev}:${relPath}`])
    return result.code === 0 ? result.stdout : undefined
  }

  /**
   * Case-insensitive fixed-string search over the store's tracked `*.md`
   * files. The pattern is passed via `-e`, so a query starting with `-`
   * cannot be read as an option.
   * @param dir - the memory store directory.
   * @param query - the literal text to find.
   * @returns matching lines in `path:lineno:line` form, unsorted.
   */
  async grep(dir: string, query: string): Promise<string[]> {
    const result = await this.git(dir, ['grep', '-n', '-i', '-F', '-e', query, '--', '*.md'])
    if (result.code !== 0 || result.stdout === '') return []
    return result.stdout.split('\n').filter(line => line !== '')
  }

  /**
   * Run one git command in `dir`, collecting bounded stdout and stderr. A call
   * that collides on git's `index.lock` (another process owns the index
   * momentarily) is retried with short backoff — same-process writes are
   * serialized by the service, this covers cross-process races.
   */
  private async git(dir: string, args: readonly string[]): Promise<GitResult> {
    let result = await this.spawnGit(dir, args)
    for (let attempt = 1; attempt <= INDEX_LOCK_RETRIES && isIndexLockCollision(result); attempt++) {
      await new Promise(resolve => setTimeout(resolve, 25 * attempt))
      result = await this.spawnGit(dir, args)
    }
    return result
  }

  /** One git spawn through the injected function, without retry. */
  private async spawnGit(dir: string, args: readonly string[]): Promise<GitResult> {
    const result = await this.spawnFn([this.gitBinary, ...args], dir, {
      maxBytes: MAX_OUTPUT_BYTES,
      timeoutMs: 30_000,
    })
    return { code: result.code, stdout: result.stdout, stderr: result.stderr }
  }
}

/** Whether a failed git call collided on the index lock file. */
function isIndexLockCollision(result: GitResult): boolean {
  return result.code !== 0 && result.stderr.includes('index.lock')
}
