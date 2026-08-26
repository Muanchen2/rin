// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Rin memory service — framework-free core.
 *
 * Cross-session project-experience memory distinct from skills. Skills are
 * methods — how to do something, stable and reusable. Memories are experience —
 * what happened, conclusions reached, current state — which grows and changes
 * across sessions and must survive new conversations. A memory lives in a git-
 * backed store, so it carries a change timeline and branches like a project.
 *
 * The service is storage-agnostic to scopes: `workspace` stores project
 * experience beside the project, `central` stores reusable cross-project
 * knowledge (tool paths, shared conventions). Both are git stores operated
 * through a {@link GitBackend} whose spawn function is injected, so this
 * module carries no framework dependency and runs in plain Node.
 *
 * @module rin/memory-service
 */

import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { appendFile, mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'

import { GitBackend } from './git-backend.ts'
import type {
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

export type { ChainContent, ChainStore, MergeConflict, MergeResult, SearchHit } from './types.ts'

/** How many search hits one query returns, best match first. */
const SEARCH_MAX_HITS = 10

/** Primary store directory name, git-style (`.git` → `.rin`). */
const STORE_DIR = '.rin'
/** Legacy harness store directory name, still read for compatibility. */
const LEGACY_STORE_DIR = '.dsh-memory'

/**
 * Branch names are restricted to kebab-case segments joined by `/` (e.g.
 * `task-x/attempt-a`), so parallel conclusion lines stay machine-typed and
 * cannot smuggle git metacharacters or free-form labels into branch creation.
 * Each segment starts and ends with a lowercase letter or digit.
 * @param name - the proposed branch name.
 * @returns a model-facing error message, or undefined when the name is valid.
 */
export function branchNameError(name: string): string | undefined {
  if (name.length === 0) return 'memory:branch name must not be empty — use lowercase letters, digits, and hyphens, e.g. task-x/attempt-a'
  if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\/[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/.test(name)) {
    return `memory:branch name "${name}" is invalid — use lowercase letters, digits, and hyphens (segments joined by /), e.g. task-x/attempt-a`
  }
  return undefined
}

/**
 * Serialize one store write across every caller sharing this module instance.
 * Concurrent writes from parallel callers would interleave their file writes
 * and `git add -A` staging, so a write (file change plus its commit) must run
 * atomically. Reads stay concurrent. Exported so the second git-backed store
 * (the script repository) shares the same global write chain.
 */
let writeTail: Promise<void> = Promise.resolve()
export function serializeWrite<T>(task: () => Promise<T>): Promise<T> {
  const run = writeTail.then(task, task)
  writeTail = run.then(() => undefined, () => undefined)
  return run
}

/** Write a lock debug line: to stderr when RIN_LOCK_DEBUG=1, to a per-pid
 * temp file when RIN_LOCK_DEBUG=file (interleaved stderr is unreadable under
 * heavy concurrency). */
function lockLog(...parts: unknown[]): void {
  const mode = process.env.RIN_LOCK_DEBUG
  if (mode === undefined || mode === '') return
  const line = `[${new Date().toISOString()}] ${parts.join(' ')}\n`
  if (mode === 'file') {
    void appendFile(join(tmpdir(), `rin-lock-${process.pid}.log`), line).catch(() => {})
  } else {
    process.stderr.write(line)
  }
}

/**
 * Cross-process write lock, one lock file per store.
 *
 * The in-process {@link serializeWrite} chain only serializes writers inside
 * one process; the standalone `rin` CLI runs one process per invocation, so
 * concurrent agents writing the same store would interleave their file writes
 * and `git add -A` staging exactly like the in-process race. The lock file
 * lives in the OS temp dir (named after a hash of the store path), never
 * inside the store, so it cannot leak into the store's own git tree. A lock
 * older than {@link WRITE_LOCK_STALE_MS} (e.g. after a crashed writer) is
 * reclaimed.
 */
const WRITE_LOCK_STALE_MS = 30_000
/** 300 × 100ms = 30s of queueing headroom; a burst of concurrent writers
 * (e.g. an interop test storm) may each hold the lock for ~0.7s, so a 3s cap
 * made legitimate waiters fail with "store is busy". */
const WRITE_LOCK_RETRIES = 300
const WRITE_LOCK_RETRY_DELAY_MS = 100

/** Run `task` while holding the store's cross-process write lock. Exported
 * for the script repository, which locks its own directory the same way. */
export async function withWriteLock<T>(storeDir: string, task: () => Promise<T>): Promise<T> {
  const lockPath = writeLockPath(storeDir)
  const debug = process.env.RIN_LOCK_DEBUG === '1'
  lockLog(`trying ${lockPath}`)
  let acquiredAt = -1
  for (let attempt = 0; ; attempt++) {
    try {
      const handle = await open(lockPath, 'wx')
      await handle.writeFile(`${process.pid} ${Date.now()}\n`)
      await handle.close()
      acquiredAt = Date.now()
      // reap tombstones from previous releases (no lock semantics)
      await reapTombs(lockPath)
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      lockLog(`wx EEXIST attempt=${attempt}`)
      if (attempt >= WRITE_LOCK_RETRIES) {
        throw new Error('memory: store is busy, another writer holds the lock')
      }
      if (await isStaleWriteLock(lockPath)) {
        lockLog(`reclaiming stale lock`)
        await rm(lockPath, { force: true }).catch(() => {})
        continue
      }
      await new Promise(resolve => setTimeout(resolve, WRITE_LOCK_RETRY_DELAY_MS))
    }
  }
  lockLog(`acquired at ${acquiredAt}`)
  try {
    if (debug) await new Promise(resolve => setTimeout(resolve, process.env.RIN_LOCK_HOLD_MS === undefined ? 800 : Number(process.env.RIN_LOCK_HOLD_MS)))
    return await task()
  } finally {
    lockLog(`releasing at ${Date.now()}`)
    // Release by RENAMING our own lock to a tombstone — never by deleting.
    // On Windows, DeleteFile on a file another handle has open (e.g. a stale
    // check reading it, or antivirus scanning it) puts the file into
    // delete-pending state; during that window CreateFile can succeed and
    // "re-create" the lock, and the finishing delete then removes that fresh
    // lock — handing the lock to two writers. MoveFileEx has no such pending
    // state: it atomically moves whatever file the path holds at that
    // instant, and while we hold the lock no other writer can re-create it
    // (their `wx` fails with EEXIST), so the rename can only move our own
    // lock. If the rename fails (sharing violation etc.), the lock is left
    // behind and writers eventually fail with "store is busy" — far safer
    // than two writers at once.
    try {
      const content = await readFile(lockPath, 'utf8')
      if (content.startsWith(`${process.pid} `)) {
        await rename(lockPath, `${lockPath}.tomb-${process.pid}-${Date.now()}`)
      }
    } catch {
      // lock already gone: nothing to release
    }
  }
}

/** Remove a store's accumulated tombstones (they carry no lock semantics). */
async function reapTombs(lockPath: string): Promise<void> {
  try {
    const dir = dirname(lockPath)
    const base = basename(lockPath)
    for (const name of await readdir(dir)) {
      if (name.startsWith(`${base}.tomb-`)) {
        await rm(join(dir, name), { force: true }).catch(() => {})
      }
    }
  } catch {
    // temp dir unreadable: tombstones are harmless
  }
}

/** The temp-dir lock file path for a store (path-hash named, case-folded). */
function writeLockPath(storeDir: string): string {
  const digest = createHash('sha1').update(storeDir.toLowerCase()).digest('hex').slice(0, 16)
  return join(tmpdir(), `rin-${digest}.lock`)
}

/**
 * Whether a lock file looks abandoned.
 *
 * Only a lock whose content carries a parseable stamp older than
 * {@link WRITE_LOCK_STALE_MS} is reclaimed. Empty or unreadable content is
 * treated as HELD: it usually means another writer just created the lock and
 * is still stamping it. A mtime-based fallback is deliberately NOT used —
 * under Windows delete/recreate races `stat().mtimeMs` was observed to return
 * 0, which made a brand-new lock look ~20 days old and got it reclaimed while
 * its owner was mid-write. A crashed writer that leaves an empty lock stalls
 * writers with a clear "store is busy" error until removed manually, which is
 * far safer than two writers holding the lock at once.
 */
async function isStaleWriteLock(lockPath: string): Promise<boolean> {
  try {
    const content = await readFile(lockPath, 'utf8')
    // A valid stamp is exactly "<pid> <timestamp>\n". Anything else — empty
    // content mid-initialization, a half-written stamp, garbage — is treated
    // as HELD. Caution: Number('') is 0, so parsing a blank stamp as a
    // timestamp would make a brand-new lock look ~20 days old and get it
    // reclaimed while its owner is still stamping it; the strict regex is
    // what prevents that.
    const match = /^(\d+) (\d+)\n?$/.exec(content)
    if (match === null) {
      lockLog(`stale-check ${lockPath} content=${JSON.stringify(content)} malformed => held`)
      return false
    }
    const timestamp = Number(match[2])
    const stale = Date.now() - timestamp > WRITE_LOCK_STALE_MS
    lockLog(`stale-check ${lockPath} content=${JSON.stringify(content)} age=${Date.now() - timestamp}ms stale=${stale}`)
    return stale
  } catch {
    lockLog(`stale-check ${lockPath} unreadable => held`)
    return false
  }
}

/**
 * Extract the ids named in a node's `相关记忆:` line — the memory web's
 * edges. Both half- and full-width colons are accepted (the harness writes
 * half-width, agents may type full-width); entries are split on `,` `，` `、`,
 * trimmed, deduplicated, order-preserving. The FIRST matching line wins,
 * mirroring the harness renderer.
 * @param content - a node body.
 * @returns the declared neighbor ids; empty when the body carries no line.
 */
export function parseRelatedIds(content: string): string[] {
  const match = /相关记忆[:：]\s*([^\n]+)/.exec(content)
  if (match === null) return []
  return splitIdList(match[1]!)
}

/** Split one comma/fullwidth-comma/enum-comma separated id list, trimmed and deduplicated. */
function splitIdList(raw: string): string[] {
  const seen = new Set<string>()
  const ids: string[] = []
  for (const part of raw.split(/[,，、]/)) {
    const id = part.trim()
    if (id === '' || seen.has(id)) continue
    seen.add(id)
    ids.push(id)
  }
  return ids
}

/**
 * Merge ids into a body's trailing `相关记忆:` line, creating the line when
 * absent (appended at the very end of the body — the web-edge convention).
 * Ids already on the line are skipped, so repeated writes stay clean.
 * @param content - the node body to merge into.
 * @param ids - the neighbor ids to add.
 * @returns the updated body; unchanged when every id is already present.
 */
export function appendRelatedIds(content: string, ids: readonly string[]): string {
  const fresh = ids.filter(id => !parseRelatedIds(content).includes(id))
  if (fresh.length === 0) return content
  const match = /相关记忆[:：][^\n]*/.exec(content)
  if (match !== null) {
    // index-based splice: ids may contain `$`, which String.replace would eat
    const at = match.index
    const lineEnd = at + match[0].length
    return `${content.slice(0, lineEnd)}, ${fresh.join(', ')}${content.slice(lineEnd)}`
  }
  const base = content.trimEnd()
  return `${base}\n相关记忆: ${fresh.join(', ')}`
}

/**
 * Ids that differ from `id` only in `-` vs `/` segment boundaries, sorted
 * (e.g. `handoff-x` vs `handoff/x`). Auto-derived ids flatten `/` to `-`, so
 * such a twin usually means one memo exists under two addresses while reads
 * under either single address see only their own copy.
 * @param ids - the candidate id list.
 * @param id - the written id whose spelling variants to find.
 * @returns the variant ids, sorted.
 */
export function variantIds(ids: readonly string[], id: string): string[] {
  const folded = id.replace(/[/-]/g, '#')
  return ids.filter(other => other !== id && other.replace(/[/-]/g, '#') === folded).sort()
}

/**
 * Ids sharing `id`'s exact parent path (excluding `id` itself), sorted.
 * Root-level ids match other root-level ids; a nested id only matches ids in
 * its own directory, never descendants.
 * @param ids - the candidate id list.
 * @param id - the id whose siblings to find.
 * @returns the sibling ids, sorted.
 */
export function similarIds(ids: readonly string[], id: string): string[] {
  const parent = id.includes('/') ? id.slice(0, id.lastIndexOf('/')) : ''
  return ids
    .filter((other) => {
      if (other === id) return false
      const otherParent = other.includes('/') ? other.slice(0, other.lastIndexOf('/')) : ''
      return otherParent === parent
    })
    .sort()
}

/**
 * Memory store service over git-backends.
 *
 * @param git - the git backend to operate stores with (spawn injected).
 * @param options - resolved options.
 * @param options.centralRoot - central (cross-project) memory store directory;
 *   defaults to `<dshHome>/memory` (`~/.dsh/memory`).
 */
export class MemoryService {
  private readonly git: GitBackend
  private readonly centralRootDir: string
  /** Whether the caller explicitly configured centralRoot (disables the legacy fallback). */
  private readonly centralRootExplicit: boolean

  constructor(git: GitBackend, options: { centralRoot?: string } = {}) {
    this.git = git
    this.centralRootExplicit = options.centralRoot !== undefined
    this.centralRootDir = options.centralRoot ?? join(homedir(), '.rin')
  }

  /**
   * Write one memory node to a store, committing the change so it is recorded
   * and revertable.
   * @param scope - which store to write into.
   * @param workspace - resolver for the workspace path (used only for `scope: 'workspace'`).
   * @param input - the memory title/content and the message describing this change.
   * @returns the node and its full change timeline.
   */
  async remember(
    scope: MemoryScope,
    workspace: string | undefined,
    input: { id: string; title: string; content: string; message?: string },
  ): Promise<MemoryWriteResult> {
    return serializeWrite(async () => {
      // store dir is resolved (not initialized) before the lock; git init
      // itself runs INSIDE the lock so concurrent first-writes cannot race
      // repository creation against each other's commits.
      const dir = await this.pickStoreDir(scope, workspace)
      return withWriteLock(dir, async () => {
        await this.git.ensureRepo(dir)
        const relPath = nodePath(input.id)
        await writeUtf8(join(dir, relPath), `# ${input.title}\n\n${input.content}\n`)
        await this.git.commit(dir, input.message ?? `memory: ${input.title}`)
        return {
          node: { id: input.id, title: input.title, content: input.content, scope, branch: 'default' },
          timeline: await this.timeline(scope, workspace, input.id),
        }
      })
    })
  }

  /**
   * Read one memory node and its timeline.
   * @param scope - which store to read from.
   * @param workspace - workspace path (used only for `scope: 'workspace'`).
   * @param id - the memory node id.
   * @returns the node and timeline, or undefined when absent.
   */
  async read(
    scope: MemoryScope,
    workspace: string | undefined,
    id: string,
  ): Promise<{ node: MemoryNode; timeline: MemoryTimelineEntry[] } | undefined> {
    const dir = await this.resolveStore(scope, workspace)
    if (!(await this.git.hasCommits(dir))) return undefined
    const content = await this.git.readFile(dir, nodePath(id))
    if (content === undefined) return undefined
    const title = firstHeading(content) ?? id
    return { node: { id, title, content: stripHeading(content), scope, branch: 'default' }, timeline: await this.timeline(scope, workspace, id) }
  }

  /**
   * Full-text search one store: case-insensitive literal matches over node
   * bodies, ranked by match count. Archived nodes are excluded.
   * @param scope - which store to search.
   * @param workspace - workspace path (used only for `scope: 'workspace'`).
   * @param query - the literal text to find; empty queries yield no hits.
   * @returns the top hits, best match first.
   */
  async search(scope: MemoryScope, workspace: string | undefined, query: string): Promise<SearchHit[]> {
    const dir = await this.resolveStore(scope, workspace)
    return this.searchAt(dir, query)
  }

  /**
   * Full-text search every store on the ancestor chain, nearest first, then
   * the central store — the search counterpart of `loadChain`.
   * @param workspace - the directory whose ancestor chain to search.
   * @param query - the literal text to find.
   * @returns one entry per store with at least one hit.
   */
  async searchChain(workspace: string, query: string): Promise<Array<{ store: string; hits: SearchHit[] }>> {
    const found: Array<{ store: string; hits: SearchHit[] }> = []
    for (const store of await this.ancestorStores(workspace)) {
      if (!(await this.storeHasCommits(store))) continue
      const hits = await this.searchAt(store, query)
      if (hits.length > 0) found.push({ store, hits })
    }
    if (await this.storeHasCommits(this.centralRootDir)) {
      const hits = await this.searchAt(this.centralRootDir, query)
      if (hits.length > 0) found.push({ store: this.centralRootDir, hits })
    }
    return found
  }

  /** Search one already-resolved store directory. */
  private async searchAt(dir: string, query: string): Promise<SearchHit[]> {
    if (query.length === 0 || !(await this.git.hasCommits(dir))) return []
    const byId = new Map<string, { title: string; snippet: string; count: number }>()
    for (const line of await this.git.grep(dir, query)) {
      const firstColon = line.indexOf(':')
      const path = firstColon < 0 ? line : line.slice(0, firstColon)
      if (!path.endsWith('.md') || path.startsWith('archive/')) continue
      const content = line.slice(firstColon + 1)
      const text = content.slice(content.indexOf(':') + 1).trim()
      if (text === '') continue
      const id = path.slice(0, -3)
      const entry = byId.get(id)
      if (entry === undefined) byId.set(id, { title: id, snippet: text, count: 1 })
      else entry.count += 1
    }
    const ranked = [...byId.entries()]
      .sort((left, right) => right[1].count - left[1].count)
      .slice(0, SEARCH_MAX_HITS)
    const hits: SearchHit[] = []
    for (const [id, entry] of ranked) {
      const content = await this.git.readFile(dir, nodePath(id))
      hits.push({
        id,
        title: content === undefined ? entry.title : (firstHeading(content) ?? entry.title),
        snippet: entry.snippet,
        matchCount: entry.count,
      })
    }
    return hits
  }

  /**
   * List the current memory node ids in a store.
   * @param scope - which store to scan.
   * @param workspace - workspace path (used only for `scope: 'workspace'`).
   * @param prefix - optional id prefix filter; when omitted, archived nodes
   *   (`archive/…`) are hidden so the active catalogue stays lean.
   * @returns the sorted list of matching node ids.
   */
  async list(scope: MemoryScope, workspace: string | undefined, prefix?: string): Promise<string[]> {
    const dir = await this.resolveStore(scope, workspace)
    if (!(await this.git.hasCommits(dir))) return []
    const ids = await this.listMarkdownIds(dir)
    if (prefix === undefined) return ids.filter(id => !id.startsWith('archive/'))
    return ids.filter(id => id.startsWith(prefix))
  }

  /**
   * Read a memory node's complete change history, newest first.
   *
   * The earliest commit that touched the node's file is `created`; every later
   * commit is `updated`. Entries carry the backing git revision so future
   * revert/diff operations can address them.
   * @param scope - which store to read from.
   * @param workspace - workspace path (used only for `scope: 'workspace'`).
   * @param id - the memory node id.
   * @returns the timeline entries.
   */
  async timeline(scope: MemoryScope, workspace: string | undefined, id: string): Promise<MemoryTimelineEntry[]> {
    const dir = await this.resolveStore(scope, workspace)
    return this.timelineAt(dir, nodePath(id))
  }

  /**
   * Collect the existing memory stores along `workspace`'s ancestor chain,
   * nearest first, ending at the filesystem root. Levels without a store are
   * skipped and NEVER created — chain reads must not materialize stores.
   * Each level prefers the `.rin` store and falls back to the legacy
   * `.dsh-memory` (harness) store.
   * @param workspace - the directory whose ancestor chain to walk.
   * @returns absolute store directories (`.rin` or `.dsh-memory`), nearest first.
   */
  async ancestorStores(workspace: string): Promise<string[]> {
    const stores: string[] = []
    let dir = resolve(workspace)
    for (;;) {
      const primary = join(dir, STORE_DIR)
      const legacy = join(dir, LEGACY_STORE_DIR)
      try {
        if ((await stat(primary)).isDirectory()) {
          stores.push(primary)
        } else if ((await stat(legacy)).isDirectory()) {
          stores.push(legacy)
        }
      } catch {
        // no store at this level
      }
      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
    return stores
  }

  /**
   * List the memory node ids of the complete inheritance chain: every existing
   * store along `workspace`'s ancestor directories, nearest first, followed by
   * the central (global) store when it has content.
   * @param workspace - the directory whose ancestor chain to walk.
   * @returns one entry per existing, committed store on the chain.
   */
  async listChain(workspace: string): Promise<ChainStore[]> {
    const chain: ChainStore[] = []
    for (const store of await this.ancestorStores(workspace)) {
      if (!(await this.storeHasCommits(store))) continue
      chain.push({ store, ids: await this.listMarkdownIds(store) })
    }
    if (await this.storeHasCommits(this.centralRootDir)) {
      chain.push({ store: this.centralRootDir, ids: await this.listMarkdownIds(this.centralRootDir) })
    }
    return chain
  }

  /**
   * Load every memory node of the complete inheritance chain — the injection
   * view: ancestor-directory stores nearest first, then the central store.
   * @param workspace - the directory whose ancestor chain to walk.
   * @returns one entry per existing, committed store with its full nodes.
   */
  async loadChain(workspace: string): Promise<ChainContent[]> {
    const chain: ChainContent[] = []
    for (const store of await this.ancestorStores(workspace)) {
      if (!(await this.storeHasCommits(store))) continue
      chain.push({ store, scope: 'workspace', nodes: await this.loadStoreNodes(store, 'workspace') })
    }
    if (await this.storeHasCommits(this.centralRootDir)) {
      chain.push({ store: this.centralRootDir, scope: 'central', nodes: await this.loadStoreNodes(this.centralRootDir, 'central') })
    }
    return chain
  }

  /**
   * Read one node from the complete inheritance chain, nearest store first,
   * falling back to the central store.
   * @param workspace - the directory whose ancestor chain to walk.
   * @param id - the memory node id.
   * @returns the node, its timeline, and the store that held it; undefined when absent everywhere.
   */
  async readChain(
    workspace: string,
    id: string,
  ): Promise<{ node: MemoryNode; timeline: MemoryTimelineEntry[]; store: string } | undefined> {
    const relPath = nodePath(id)
    for (const store of await this.ancestorStores(workspace)) {
      const found = await this.readNodeAt(store, relPath, id, 'workspace')
      if (found !== undefined) return found
    }
    if (await this.storeHasCommits(this.centralRootDir)) {
      return this.readNodeAt(this.centralRootDir, relPath, id, 'central')
    }
    return undefined
  }

  /** Whether a store directory exists and holds at least one commit. */
  private async storeHasCommits(dir: string): Promise<boolean> {
    try {
      if (!(await stat(dir)).isDirectory()) return false
    } catch {
      return false
    }
    return this.git.hasCommits(dir)
  }

  /** Read every node of one store. */
  private async loadStoreNodes(store: string, scope: MemoryScope): Promise<MemoryNode[]> {
    const nodes: MemoryNode[] = []
    for (const id of await this.listMarkdownIds(store)) {
      const content = await this.git.readFile(store, nodePath(id))
      if (content === undefined) continue
      nodes.push({ id, title: firstHeading(content) ?? id, content: stripHeading(content), scope, branch: 'default' })
    }
    return nodes
  }

  /** Read one node inside an already-resolved store, or undefined when absent. */
  private async readNodeAt(
    store: string,
    relPath: string,
    id: string,
    scope: MemoryScope,
  ): Promise<{ node: MemoryNode; timeline: MemoryTimelineEntry[]; store: string } | undefined> {
    const content = await this.git.readFile(store, relPath)
    if (content === undefined) return undefined
    const title = firstHeading(content) ?? id
    return {
      node: { id, title, content: stripHeading(content), scope, branch: 'default' },
      timeline: await this.timelineAt(store, relPath),
      store,
    }
  }

  /** One node's change history inside an already-resolved store. */
  private async timelineAt(store: string, relPath: string): Promise<MemoryTimelineEntry[]> {
    const history = await this.git.logFile(store, relPath)
    return history.map((entry, index) => ({
      revision: entry.revision,
      at: entry.at,
      action: index === history.length - 1 ? 'created' : 'updated',
      message: entry.message,
    }))
  }

  /** The resolved central store directory (never created by this getter). */
  centralRoot(): string {
    return this.centralRootDir
  }

  /**
   * Resolve the store directory for a scope, creating and initializing it when
   * absent — the explicit `init` entry point.
   * @param scope - which store to ensure.
   * @param workspace - workspace path (used only for `scope: 'workspace'`).
   * @returns the store directory.
   */
  async ensureStore(scope: MemoryScope, workspace: string | undefined): Promise<string> {
    const dir = await this.pickStoreDir(scope, workspace)
    return withWriteLock(dir, async () => {
      await this.git.ensureRepo(dir)
      return dir
    })
  }

  /**
   * Resolve the git store directory for a scope, creating and initializing it when absent. */
  private async resolveStore(scope: MemoryScope, workspace: string | undefined): Promise<string> {
    const dir = await this.pickStoreDir(scope, workspace)
    await this.git.ensureRepo(dir)
    return dir
  }

  /**
   * The store directory for a scope, WITHOUT creating it: prefers the `.rin`
   * store, falls back to a legacy `.dsh-memory` (harness) store, and defaults
   * to `.rin` when neither exists. Public so the CLI can report the same
   * resolved path the service uses.
   */
  async storeDirOf(scope: MemoryScope, workspace: string | undefined): Promise<string> {
    return this.pickStoreDir(scope, workspace)
  }

  /** Pick the store directory for a scope (`.rin` preferred, legacy fallback). */
  private async pickStoreDir(scope: MemoryScope, workspace: string | undefined): Promise<string> {
    if (scope === 'central') {
      if (existsSync(this.centralRootDir)) return this.centralRootDir
      // Legacy fallback only when the caller did NOT explicitly configure a
      // central root — an explicit root (e.g. a test temp dir) must be used
      // as-is and never silently redirect to the real ~/.dsh/memory.
      if (!this.centralRootExplicit) {
        const legacyCentral = join(homedir(), '.dsh', 'memory')
        if (existsSync(legacyCentral)) return legacyCentral
      }
      return this.centralRootDir
    }
    if (workspace === undefined || workspace === '') {
      throw new Error('memory: a workspace path is required for the workspace store')
    }
    const primary = join(workspace, STORE_DIR)
    const legacy = join(workspace, LEGACY_STORE_DIR)
    if (existsSync(primary)) return primary
    if (existsSync(legacy)) return legacy
    return primary
  }

  /** Read store-relative `*.md` node ids recursively; `.git` internals and README.md never count. */
  private async listMarkdownIds(dir: string): Promise<string[]> {
    const walk = async (relative: string): Promise<string[]> => {
      const found: string[] = []
      let names: string[]
      try {
        names = await readdir(join(dir, relative))
      } catch {
        return found
      }
      for (const name of names) {
        const rel = relative === '' ? name : `${relative}/${name}`
        const info = await stat(join(dir, rel)).catch(() => undefined)
        if (info === undefined) continue
        if (info.isDirectory()) {
          if (name === '.git') continue
          found.push(...await walk(rel))
        } else if (name.endsWith('.md') && name !== 'README.md') {
          found.push(rel.slice(0, -3))
        }
      }
      return found
    }
    return (await walk('')).sort()
  }

  /**
   * Create a branch from the current HEAD and switch to it — the start of a
   * parallel conclusion line (e.g. two approaches explored at once).
   * @param scope - which store to branch.
   * @param workspace - workspace path (used only for `scope: 'workspace'`).
   * @param name - the new branch name, in the format `task-x/attempt-a`.
   * @throws when `name` violates the branch-name format.
   */
  async branch(scope: MemoryScope, workspace: string | undefined, name: string): Promise<{ branch: string }> {
    const error = branchNameError(name)
    if (error !== undefined) throw new Error(error)
    return serializeWrite(async () => {
      const dir = await this.pickStoreDir(scope, workspace)
      return withWriteLock(dir, async () => {
        await this.git.ensureRepo(dir)
        await this.git.createBranch(dir, name)
        return { branch: name }
      })
    })
  }

  /** Switch to an existing branch. */
  async checkout(scope: MemoryScope, workspace: string | undefined, name: string): Promise<{ branch: string }> {
    return serializeWrite(async () => {
      const dir = await this.pickStoreDir(scope, workspace)
      return withWriteLock(dir, async () => {
        await this.git.ensureRepo(dir)
        await this.git.checkoutBranch(dir, name)
        return { branch: name }
      })
    })
  }

  /** The current branch name of a store. */
  async currentBranch(scope: MemoryScope, workspace: string | undefined): Promise<string | undefined> {
    const dir = await this.resolveStore(scope, workspace)
    return this.git.currentBranch(dir)
  }

  /** Every branch of a store, sorted. */
  async listBranches(scope: MemoryScope, workspace: string | undefined): Promise<string[]> {
    const dir = await this.resolveStore(scope, workspace)
    return this.git.listBranches(dir)
  }

  /**
   * Merge `from` into the current branch. A clean merge commits and reports
   * the node ids it brought in. Conflicts roll the merge back and report both
   * sides per node — the caller reconciles (e.g. updates the target node to a
   * combined conclusion) and retries, optionally with a conflict strategy that
   * resolves conflicts in favor of the current branch (`ours`) or the merged
   * branch (`theirs`).
   * @param scope - which store to merge in.
   * @param workspace - workspace path (used only for `scope: 'workspace'`).
   * @param from - the branch to merge into the current one.
   * @param strategy - conflict resolution strategy for the merge.
   */
  async merge(
    scope: MemoryScope,
    workspace: string | undefined,
    from: string,
    strategy?: 'ours' | 'theirs',
  ): Promise<MergeResult> {
    return serializeWrite(async () => {
      const dir = await this.pickStoreDir(scope, workspace)
      return withWriteLock(dir, async () => {
        await this.git.ensureRepo(dir)
        const headBefore = await this.git.revParseHead(dir)
        const clean = await this.git.startMerge(dir, from, strategy)
        if (clean) {
          await this.git.commit(dir, `memory: merge branch ${from}`)
          const changed = headBefore === undefined ? [] : await this.git.diffFiles(dir, headBefore, 'HEAD')
          const merged = changed
            .filter(path => path.endsWith('.md'))
            .map(path => path.slice(0, -3))
          return { merged, conflicts: [] }
        }
        const conflicts: MergeConflict[] = []
        for (const relPath of await this.git.conflictedFiles(dir)) {
          const id = relPath.endsWith('.md') ? relPath.slice(0, -3) : relPath
          const toContent = await this.git.showFile(dir, 'HEAD', relPath)
          const fromContent = await this.git.showFile(dir, from, relPath)
          conflicts.push({ id, toContent: toContent ?? '', fromContent: fromContent ?? '' })
        }
        await this.git.abortMerge(dir)
        return { merged: [], conflicts }
      })
    })
  }

  /**
   * Restore a memory node to a previous revision, committed as a new change.
   * The revert itself lands on the timeline, so nothing is ever lost.
   * @param scope - which store to operate on.
   * @param workspace - workspace path (used only for `scope: 'workspace'`).
   * @param id - the memory node id.
   * @param revision - the git revision to restore (from `timeline`).
   * @returns the reverted node and its updated timeline.
   * @throws when the revision does not contain the node.
   */
  async revert(
    scope: MemoryScope,
    workspace: string | undefined,
    id: string,
    revision: string,
  ): Promise<MemoryWriteResult> {
    return serializeWrite(async () => {
      const dir = await this.pickStoreDir(scope, workspace)
      return withWriteLock(dir, async () => {
        await this.git.ensureRepo(dir)
        const relPath = nodePath(id)
        const content = await this.git.showFile(dir, revision, relPath)
        if (content === undefined) {
          throw new Error(`memory: revision "${revision}" does not contain "${id}"`)
        }
        await writeUtf8(join(dir, relPath), content)
        await this.git.commit(dir, `memory: revert ${id} to ${revision.slice(0, 12)}`)
        return {
          node: { id, title: firstHeading(content) ?? id, content: stripHeading(content), scope, branch: 'default' },
          timeline: await this.timeline(scope, workspace, id),
        }
      })
    })
  }

  /**
   * Permanently delete a node from a store, committed so the removal is
   * recorded and revertable through git history.
   * @param scope - which store to remove from.
   * @param workspace - workspace path (used only for `scope: 'workspace'`).
   * @param id - the memory node id.
   * @throws when the node does not exist.
   */
  async remove(scope: MemoryScope, workspace: string | undefined, id: string): Promise<void> {
    return serializeWrite(async () => {
      const dir = await this.pickStoreDir(scope, workspace)
      return withWriteLock(dir, async () => {
        await this.git.ensureRepo(dir)
        const relPath = nodePath(id)
        if (await this.git.readFile(dir, relPath) === undefined) {
          throw new Error(`memory: no memory "${id}" to remove`)
        }
        await rm(join(dir, relPath))
        await this.git.commit(dir, `memory: remove ${id}`)
      })
    })
  }

  /**
   * Move a node out of the active catalogue into `archive/<id>`, committed.
   * Archived nodes are hidden from listings and context injection but remain
   * readable as `archive/<id>` and restorable via `unarchive`.
   * @param scope - which store to archive in.
   * @param workspace - workspace path (used only for `scope: 'workspace'`).
   * @param id - the memory node id.
   * @returns the archived id (`archive/<id>`).
   * @throws when the node does not exist.
   */
  async archive(scope: MemoryScope, workspace: string | undefined, id: string): Promise<{ id: string }> {
    return serializeWrite(async () => {
      const dir = await this.pickStoreDir(scope, workspace)
      return withWriteLock(dir, async () => {
        await this.git.ensureRepo(dir)
        const relPath = nodePath(id)
        if (await this.git.readFile(dir, relPath) === undefined) {
          throw new Error(`memory: no memory "${id}" to archive`)
        }
        const archivedId = `archive/${id}`
        await mkdir(dirname(join(dir, nodePath(archivedId))), { recursive: true })
        await rename(join(dir, relPath), join(dir, nodePath(archivedId)))
        await this.git.commit(dir, `memory: archive ${id}`)
        return { id: archivedId }
      })
    })
  }

  /**
   * Restore an archived node back to its original id, committed. Accepts the
   * archived id (`archive/<id>`) or the bare original id.
   * @param scope - which store to restore in.
   * @param workspace - workspace path (used only for `scope: 'workspace'`).
   * @param id - the archived (or original) node id.
   * @returns the restored id.
   * @throws when no archived node exists for that id.
   */
  async unarchive(scope: MemoryScope, workspace: string | undefined, id: string): Promise<{ id: string }> {
    return serializeWrite(async () => {
      const dir = await this.pickStoreDir(scope, workspace)
      return withWriteLock(dir, async () => {
        await this.git.ensureRepo(dir)
        const archived = id.startsWith('archive/') ? id : `archive/${id}`
        const relPath = nodePath(archived)
        if (await this.git.readFile(dir, relPath) === undefined) {
          throw new Error(`memory: no archived memory "${id}" to restore`)
        }
        const original = archived.slice('archive/'.length)
        await mkdir(dirname(join(dir, nodePath(original))), { recursive: true })
        await rename(join(dir, relPath), join(dir, nodePath(original)))
        await this.git.commit(dir, `memory: unarchive ${original}`)
        return { id: original }
      })
    })
  }
}

/**
 * Map a memory id to its store-relative path. A `/`-separated id becomes a
 * nested path (`bugfix/alpha` → `bugfix/alpha.md`); every segment must be
 * non-empty and free of path traversal, separators, filesystem-hostile
 * characters, and Windows reserved device names (`con`, `prn`, `aux`, `nul`,
 * `com1..9`, `lpt1..9`, with or without an extension).
 */
function nodePath(id: string): string {
  if (id.length === 0 || id !== id.trim() || /[\\<>:"|?*\u0000-\u001f]/.test(id)) {
    throw new Error(`memory: invalid id "${id}"`)
  }
  if (id.split('/').some(segment => segment === '' || segment === '.' || segment === '..')) {
    throw new Error(`memory: invalid id "${id}"`)
  }
  // Windows reserved device names survive the checks above but break on real
  // Windows filesystems (mkdir succeeds yet the directory is unreadable).
  if (id.split('/').some(isWindowsReservedSegment)) {
    throw new Error(`memory: invalid id "${id}"`)
  }
  return `${id}.md`
}

/** Whether a path segment is a Windows reserved device name (case-insensitive). */
function isWindowsReservedSegment(segment: string): boolean {
  return /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(segment)
}

/** Write a UTF-8 file at `path`, creating parent directories. */
async function writeUtf8(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, content, 'utf8')
}

/** Read the first `# ` heading of a memory body, when present. */
function firstHeading(content: string): string | undefined {
  const match = /^#\s+(.+)$/m.exec(content)
  return match?.[1]?.trim()
}

/** Strip the leading `# title` line from a body for the machine-readable title field. */
function stripHeading(content: string): string {
  return content.replace(/^#\s+.+$/m, '').trim()
}
