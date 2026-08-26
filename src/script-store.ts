// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * The script repository (`<project>/.rin-scripts/`) — storage core.
 *
 * Scripts are executable files kept in their OWN git repository beside the
 * project, separate from the code repo: prose lives in memory, runnable
 * artifacts live here, and each gets content-level versioning without
 * polluting either store. `add` copies the file in (registration IS
 * promotion — unregistered files stay temporary); `run` always executes the
 * library copy; `verify` appends a `{time, exitCode, head}` record so every
 * acceptance run leaves an auditable trail.
 *
 * A script's identity is its filename minus the extension (flat layout) —
 * there is no separate name field, so name and reality cannot diverge. Each
 * file self-describes through a comment-syntax header (目的/用法/期望/覆盖)
 * parsed from the first 30 lines, so one artifact carries both the code and
 * its documentation.
 *
 * All writes go through the shared {@link serializeWrite} chain and the same
 * per-directory cross-process lock as memory stores, over an injected
 * {@link GitBackend}.
 *
 * @module rin/script-store
 */

import { appendFile, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import type { GitBackend } from './git-backend.ts'
import { serializeWrite, withWriteLock } from './memory-service.ts'

/** The project-local script repository directory name. */
export const SCRIPTS_DIR = '.rin-scripts'
/** Verify logs live under this directory inside the script repository. */
export const VERIFY_DIR = '.verify'

/** File extensions a registered script may carry (each maps to an interpreter). */
export const SCRIPT_EXTENSIONS = ['.ts', '.js', '.mjs', '.cjs', '.py', '.ps1', '.sh', '.bat', '.cmd'] as const

/** The four header fields a script may declare, in canonical order. */
const HEADER_FIELD_NAMES = ['目的', '用法', '期望', '覆盖'] as const

/** Comment prefixes that may carry header fields. */
const COMMENT_PREFIXES = ['#', '//', '--'] as const

/** How many leading lines are scanned for header fields. */
const HEADER_SCAN_LINES = 30

/**
 * The well-known hash of git's empty tree object (stable across every
 * repository). Diffing it against HEAD enumerates all tracked files without
 * extending the frozen GitBackend API.
 */
const EMPTY_TREE_HASH = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'

/** Whether a repo-relative path is a managed script file (not .verify/, not .git/). */
function isManagedName(name: string): boolean {
  if (!name.includes('/') && name.includes('.')) {
    const ext = name.slice(name.lastIndexOf('.')).toLowerCase()
    return (SCRIPT_EXTENSIONS as readonly string[]).includes(ext)
  }
  return false
}

/** Normalize CRLF/CR to LF (undefined-safe), for byte-stable comparisons and storage. */
function normalize(content: string | undefined): string | undefined {
  return content?.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
}

const normalizeEol = (content: string): string => normalize(content) ?? content

/**
 * A script's self-description, parsed from its comment header.
 * `覆盖` is optional by convention; the other three are expected (only
 * `目的` is enforced at add time).
 */
export interface ScriptHeader {
  /** 目的 — what the script is for (one sentence). */
  readonly purpose?: string
  /** 用法 — how to call it. */
  readonly usage?: string
  /** 期望 — what a passing run looks like (the verify criterion). */
  readonly expectation?: string
  /** 覆盖 — optional: which scenarios have been covered. */
  readonly coverage?: string
}

/** One registered script as resolved from the working tree. */
export interface ScriptEntry {
  readonly id: string
  /** Absolute path of the library copy. */
  readonly file: string
  /** Lowercase extension including the dot (e.g. `.mjs`). */
  readonly ext: string
  readonly header: ScriptHeader
}

/**
 * One acceptance record appended by `script verify`.
 * @param time - ISO 8601 timestamp of the run.
 * @param exitCode - the script's exit code (nonzero records ARE the point).
 * @param head - the script repository HEAD the run was executed against.
 */
export interface VerifyRecord {
  readonly time: string
  readonly exitCode: number
  readonly head: string
}

/** One health problem found by `script refresh` / status surveys. */
export interface ScriptProblem {
  readonly id: string
  readonly issue: string
}

/**
 * Parse a script's comment header out of its content: within the first
 * {@link HEADER_SCAN_LINES} lines, lines whose comment prefix is followed by
 * `<字段><:|：><value>` populate the header; scanning stops at the first
 * non-comment, non-empty, non-shebang line. First occurrence of a field wins.
 * @param content - the full script file content.
 */
export function parseScriptHeader(content: string): ScriptHeader {
  const values: Array<string | undefined> = []
  const lines = content.split(/\r?\n/).slice(0, HEADER_SCAN_LINES)
  for (const [index, raw] of lines.entries()) {
    const line = raw.trim()
    if (index === 0 && line.startsWith('#!')) continue
    if (line === '') continue
    const prefix = COMMENT_PREFIXES.find(candidate => line.startsWith(candidate))
    if (prefix === undefined) break
    const body = line.slice(prefix.length).trimStart()
    const match = /^(目的|用法|期望|覆盖)\s*[:：]\s*(.*)$/.exec(body)
    if (match === null) continue
    const slot = HEADER_FIELD_NAMES.indexOf(match[1] as (typeof HEADER_FIELD_NAMES)[number])
    if (slot < 0) continue
    if (values[slot] === undefined && match[2]!.trim() !== '') values[slot] = match[2]!.trim()
  }
  return {
    ...(values[0] === undefined ? {} : { purpose: values[0] }),
    ...(values[1] === undefined ? {} : { usage: values[1] }),
    ...(values[2] === undefined ? {} : { expectation: values[2] }),
    ...(values[3] === undefined ? {} : { coverage: values[3] }),
  }
}

/** Whether an id is addressable as a flat filename: no separators, hostile
 * characters, control chars, or leading dots. */
export function scriptIdError(id: string): string | undefined {
  if (!/^[A-Za-z0-9_\u4e00-\u9fff][A-Za-z0-9._\-\u4e00-\u9fff]*$/.test(id)) {
    return `invalid script id "${id}" — use letters, digits, hyphens, dots or underscores (no slashes or spaces), e.g. concurrency-stress`
  }
  return undefined
}

/** The interpreter candidates for a script extension, most preferred first. */
export function interpretersFor(ext: string): readonly string[] {
  switch (ext.toLowerCase()) {
    case '.ts':
    case '.js':
    case '.mjs':
    case '.cjs':
      return ['node']
    case '.py':
      return process.platform === 'win32' ? ['python'] : ['python', 'python3']
    case '.ps1':
      return ['pwsh', 'powershell']
    case '.sh':
      return ['bash']
    case '.bat':
    case '.cmd':
      return ['cmd']
    default:
      return []
  }
}

/** Interpreter argv for a library file plus extra arguments. */
export function runArgvFor(interpreter: string, file: string, extra: readonly string[]): string[] {
  switch (interpreter) {
    case 'cmd':
      return ['/c', file, ...extra]
    case 'pwsh':
    case 'powershell':
      return ['-NoProfile', '-File', file, ...extra]
    default:
      return [file, ...extra]
  }
}

/**
 * The `.rin-scripts` git repository over an injected GitBackend.
 *
 * @param git - the git backend (spawn injected).
 * @param repoDir - absolute path of the repository (usually `<cwd>/.rin-scripts`).
 */
export class ScriptStore {
  private readonly git: GitBackend
  private readonly repoDir: string

  constructor(git: GitBackend, repoDir: string) {
    this.git = git
    this.repoDir = repoDir
  }

  /** The repository directory. */
  get dir(): string {
    return this.repoDir
  }

  /**
   * Copy one source file into the library and commit it. The stored name is
   * `<id><sourceExt>`; committing distinguishes add vs update by prior
   * existence. Runs inside the shared write chain and the directory lock.
   * @param id - the script id (filename without extension).
   * @param ext - the lowercase extension to store it under.
   * @param content - the full script content to store.
   * @returns whether this was a fresh `add` or an `update`.
   */
  async save(id: string, ext: string, content: string): Promise<'add' | 'update'> {
    const existed = await this.has(id)
    return serializeWrite(async () => withWriteLock(this.repoDir, async () => {
      await this.git.ensureRepo(this.repoDir)
      // Store the canonical LF form: autocrlf-configured git normalizes blobs
      // on commit anyway, and byte-stable libraries keep dirty detection honest.
      await writeFile(this.fileOf(id, ext), normalizeEol(content), 'utf8')
      await this.git.commit(this.repoDir, existed ? `script: update ${id}` : `script: add ${id}`)
      return existed ? 'update' : 'add'
    }))
  }

  /**
   * Delete a script and its verify log, committing the removal (history
   * stays revertable).
   */
  async remove(id: string): Promise<void> {
    return serializeWrite(async () => withWriteLock(this.repoDir, async () => {
      await this.git.ensureRepo(this.repoDir)
      const entry = await this.getFromTree(id)
      if (entry === undefined) throw new Error(`no script "${id}" in ${SCRIPTS_DIR}`)
      await rm(entry.file, { force: true })
      await rm(join(this.repoDir, VERIFY_DIR, `${id}.jsonl`), { force: true })
      await this.git.commit(this.repoDir, `script: remove ${id}`)
    }))
  }

  /** Whether an id exists in the working tree. */
  async has(id: string): Promise<boolean> {
    return (await this.getFromTree(id)) !== undefined
  }

  /** Read one script from the working tree, header parsed. */
  async get(id: string): Promise<ScriptEntry | undefined> {
    return this.getFromTree(id)
  }

  /** Every script in the working tree, sorted by id. */
  async list(): Promise<ScriptEntry[]> {
    const entries: ScriptEntry[] = []
    let names: string[]
    try {
      names = await readdir(this.repoDir)
    } catch {
      return entries
    }
    for (const name of names.sort()) {
      const entry = await this.entryFromFileName(name)
      if (entry !== undefined) entries.push(entry)
    }
    return entries
  }

  /**
   * Append one verify record for a finished run and commit it. Nonzero exit
   * codes are recorded too — that is exactly what verify is for. The recorded
   * `head` is the repository HEAD the run executed against (pre-commit).
   */
  async recordVerify(id: string, exitCode: number): Promise<VerifyRecord> {
    return serializeWrite(async () => withWriteLock(this.repoDir, async () => {
      await this.git.ensureRepo(this.repoDir)
      const head = (await this.git.revParseHead(this.repoDir)) ?? ''
      const record: VerifyRecord = { time: new Date().toISOString(), exitCode, head }
      const logPath = join(this.repoDir, VERIFY_DIR, `${id}.jsonl`)
      await mkdir(dirname(logPath), { recursive: true })
      await appendFile(logPath, `${JSON.stringify(record)}\n`, 'utf8')
      await this.git.commit(this.repoDir, `verify: ${id} (exit ${exitCode})`)
      return record
    }))
  }

  /** A script's verify records, newest first, up to `limit`. */
  async verifies(id: string, limit = 3): Promise<VerifyRecord[]> {
    let raw: string
    try {
      raw = await readFile(join(this.repoDir, VERIFY_DIR, `${id}.jsonl`), 'utf8')
    } catch {
      return []
    }
    const records: VerifyRecord[] = []
    for (const line of raw.split('\n')) {
      if (line.trim() === '') continue
      try {
        const parsed = JSON.parse(line) as VerifyRecord
        if (typeof parsed.time === 'string' && typeof parsed.exitCode === 'number') {
          records.push({ time: parsed.time, exitCode: parsed.exitCode, head: parsed.head ?? '' })
        }
      } catch {
        // a torn/corrupt line is skipped, never fatal
      }
    }
    return records.reverse().slice(0, limit)
  }

  /**
   * Script files with uncommitted state, sorted: modified working-tree
   * content, files present on disk but never committed, and committed files
   * deleted from the working tree.
   *
   * Implemented WITHOUT extending the frozen GitBackend API: tracked files
   * come from diffing against the well-known empty-tree hash, and a file is
   * dirty when its working-tree bytes differ from HEAD (or either side is
   * missing).
   */
  async dirtyFiles(): Promise<string[]> {
    // Read-only survey: a missing repository simply has no dirt. Never
    // mkdir here — spawning git with a nonexistent cwd fails outright.
    if (!(await stat(this.repoDir).then(info => info.isDirectory()).catch(() => false))) return []
    const hasCommits = await this.git.hasCommits(this.repoDir)
    const tracked = new Set(
      hasCommits
        ? (await this.git.diffFiles(this.repoDir, EMPTY_TREE_HASH, 'HEAD')).filter(isManagedName)
        : [],
    )
    const onDisk = new Map<string, string>()
    for (const entry of await this.list()) onDisk.set(`${entry.id}${entry.ext}`, entry.file)
    const dirty = new Set<string>()
    for (const [name, file] of onDisk) {
      const headContent = tracked.has(name) ? await this.git.readFile(this.repoDir, name) : undefined
      const workContent = await readFile(file, 'utf8').catch(() => undefined)
      // Compare EOL-normalized: an autocrlf checkout smudges LF blobs to CRLF,
      // which is git-clean noise, not semantic dirt.
      if (normalize(workContent) !== normalize(headContent)) dirty.add(name)
    }
    for (const name of tracked) {
      if (!onDisk.has(name)) dirty.add(name)
    }
    return [...dirty].sort()
  }

  /** Full health survey: every entry plus its problems (header errors, dirt). */
  async health(): Promise<{ entries: ScriptEntry[]; problems: ScriptProblem[] }> {
    const entries = await this.list()
    const dirty = new Set(await this.dirtyFiles())
    const problems: ScriptProblem[] = []
    for (const entry of entries) {
      if (entry.header.purpose === undefined || entry.header.purpose === '') {
        problems.push({ id: entry.id, issue: '头部缺少「目的」字段' })
      }
      if (dirty.has(`${entry.id}${entry.ext}`)) {
        problems.push({ id: entry.id, issue: '库内副本有未提交改动（重新 script add 即可提交）' })
      }
    }
    return { entries, problems }
  }

  /** The current HEAD revision ('' for an unborn repository). */
  async head(): Promise<string> {
    return (await this.git.revParseHead(this.repoDir)) ?? ''
  }

  /** Resolve one working-tree file into an entry, or undefined. */
  private async getFromTree(id: string): Promise<ScriptEntry | undefined> {
    let names: string[]
    try {
      names = await readdir(this.repoDir)
    } catch {
      return undefined
    }
    for (const name of names.sort()) {
      const entry = await this.entryFromFileName(name)
      if (entry?.id === id) return entry
    }
    return undefined
  }

  /** Turn a directory listing name into an entry when it is a managed script. */
  private async entryFromFileName(name: string): Promise<ScriptEntry | undefined> {
    const dot = name.lastIndexOf('.')
    if (dot <= 0) return undefined
    const ext = name.slice(dot).toLowerCase()
    if (!(SCRIPT_EXTENSIONS as readonly string[]).includes(ext)) return undefined
    const file = join(this.repoDir, name)
    if (!(await stat(file).then(info => info.isFile()).catch(() => false))) return undefined
    const content = await readFile(file, 'utf8').catch(() => undefined)
    if (content === undefined) return undefined
    return { id: name.slice(0, dot), file, ext, header: parseScriptHeader(content) }
  }

  /** The library path for an id + extension. */
  private fileOf(id: string, ext: string): string {
    return join(this.repoDir, `${id}${ext}`)
  }
}
