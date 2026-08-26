#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * `rin` — memory system for AI agents, like git for agent project experience.
 *
 * Output contract: success prints data to stdout and exits 0; failure prints
 * an error to stderr and exits non-zero. `--json` switches to pure structured
 * output (JSON on stdout, `{"error": ...}` on stderr for failures). The
 * workspace store is `<cwd>/.dsh-memory`; the central store is
 * `~/.dsh/memory` unless `--central` overrides it.
 *
 * @module rin/cli
 */

import { spawn } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync, writeSync } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { basename, dirname, join, sep } from 'node:path'

import { GitBackend, resolveGitBinary } from './git-backend.ts'
import { MemoryService, appendRelatedIds, parseRelatedIds, similarIds, variantIds } from './memory-service.ts'
import { createNodeSpawn } from './node-spawn.ts'
import { cmdScript } from './script-cmd.ts'
import { SCRIPTS_DIR, SCRIPT_EXTENSIONS, ScriptStore } from './script-store.ts'
import type { ScriptEntry } from './script-store.ts'
import type { CommandContext } from './cli-types.ts'
import type { ChainStore, MemoryScope, MergeResult, RelatedNode, RememberHints, SearchHit } from './types.ts'

const CWD = process.cwd()

const VERSION = readPackageVersion()

/** Exit codes: 0 success, 1 runtime failure, 2 usage error. */
const EXIT_FAILURE = 1
const EXIT_USAGE = 2

const USAGE = `rin ${VERSION} — memory for agents, like git.

Usage:
  rin <command> [args] [options]
  rin --json <command> [args]   structured output for machines

Commands:
  remember <id> [-t <title>] [-m <message>] [--content <text>] [--related id1,id2]   write a node (content: --content, else stdin)
  read <id>                                                     read a node and its timeline
  list [--prefix <p>]                                           list node ids
  search <query>                                                search stores; without --scope, the cwd chain + central
  timeline <id>                                                 change history of a node
  branch <name> | branch --current                              create a branch, or show the current one
  branches                                                      list branches
  checkout <name>                                               switch branch
  merge <from> [--ours|--theirs]                                merge a branch into the current one
  archive <id>                                                  move a node out of the active catalogue
  unarchive <id>                                                restore an archived node
  remove <id>                                                   permanently delete a node
  log                                                           repository commit history
  diff <id>                                                     diff a node's last change
  revert <id> --to <revision>                                  restore a memory to a past revision
  init [--memory-only]                                     ensure memory store (+ code git repo by default)
  status                                                        project memory overview (run at session start)
  scope                                                         show the cwd ancestor store chain
  script add <path> [--id x]                                    register a script into .rin-scripts (header-checked)
  script list                                                   catalog from headers (id / purpose / last verify)
  script show <id>                                              header + recent verifications + dirty flag
  script run <id> [-- args...]                                  run the library copy (zero writes, exit passthrough)
  script verify <id> [args...]                                  run + record {time, exitCode, head} into the repo
  script rm <id>                                                remove a script and its verify log
  script refresh                                                library health: header errors + uncommitted changes
  guide                                                         full agent guide (rules, id naming, scope)
  git <args...>                                                 run the embedded git (project code version control)
  help                                                          show this help
  version                                                       show the version

Options:
  --scope <workspace|central>   which store to operate on (default: workspace = cwd)
  --central <dir>               override the central store location (default ~/.dsh/memory)
  --json                        machine-readable JSON output
  -h, --help                    show help
  -v, --version                 show version`

/** One parsed command line. */
interface ParsedArgs {
  readonly json: boolean
  readonly help: boolean
  readonly version: boolean
  readonly scope: MemoryScope | undefined
  readonly central: string | undefined
  readonly options: Record<string, string>
  readonly flags: Set<string>
  readonly command: string | undefined
  readonly positional: string[]
}

/** Parse argv into a command, positionals, and a whitelist of options. */
function parseArgs(argv: readonly string[]): ParsedArgs {
  const options: Record<string, string> = {}
  const flags = new Set<string>()
  const positional: string[] = []
  let command: string | undefined
  let scope: MemoryScope | undefined
  let central: string | undefined

  const takeValue = (name: string, inline: string | undefined, index: number): { value: string; next: number } => {
    if (inline !== undefined) return { value: inline, next: index }
    const value = argv[index + 1]
    if (value === undefined) throw new UsageError(`option --${name} requires a value`)
    return { value, next: index + 1 }
  }

  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!
    if (arg === '--') {
      positional.push(...argv.slice(index + 1))
      break
    }
    if (arg === '--json') { flags.add('json'); continue }
    if (arg === '-h' || arg === '--help') { flags.add('help'); continue }
    if (arg === '-v' || arg === '--version') { flags.add('version'); continue }
    if (arg === '--ours') { flags.add('ours'); continue }
    if (arg === '--theirs') { flags.add('theirs'); continue }
    if (arg === '--current') { flags.add('current'); continue }
    if (arg === '--memory-only') { flags.add('memory-only'); continue }
    if (arg.startsWith('--') || (arg.startsWith('-') && arg.length > 1)) {
      const eq = arg.indexOf('=')
      const name = arg.slice(arg.startsWith('--') ? 2 : 1, eq < 0 ? undefined : eq)
      const inline = eq < 0 ? undefined : arg.slice(eq + 1)
      if (name === 'scope') {
        const { value, next } = takeValue(name, inline, index)
        if (value !== 'workspace' && value !== 'central') {
          throw new UsageError('--scope must be "workspace" or "central"')
        }
        scope = value
        index = next
        continue
      }
      const longName = name === 't' ? 'title' : name === 'm' ? 'message' : name === 'd' ? 'description' : name
      if (longName === 'central' || longName === 'title' || longName === 'message' || longName === 'content' || longName === 'prefix' || longName === 'description' || longName === 'to' || longName === 'related' || longName === 'id') {
        const { value, next } = takeValue(name, inline, index)
        options[longName] = value
        if (longName === 'central') central = value
        index = next
        continue
      }
      throw new UsageError(`unknown option --${name}`)
    }
    if (command === undefined) command = arg
    else positional.push(arg)
    // `rin git <args...>` passes EVERYTHING through to git verbatim — git's
    // own flags (-m, --amend, -C …) must not be interpreted by our parser.
    if (command === 'git') {
      positional.push(...argv.slice(index + 1))
      break
    }
  }
  return { json: flags.has('json'), help: flags.has('help'), version: flags.has('version'), scope, central, options, flags, command, positional }
}

/** A command-line usage error: reported to stderr with exit code 2. */
class UsageError extends Error {}

/** Write the success output: human text or JSON, plus a trailing newline. */
function out(json: boolean, human: () => string, data: unknown): void {
  process.stdout.write(`${json ? JSON.stringify(data, null, 2) : human()}\n`)
}

/** Write the failure output to stderr and set the exit code. */
function reportError(json: boolean, code: number, message: string): void {
  process.stderr.write(`${json ? JSON.stringify({ error: message }) : `rin: ${message}`}\n`)
  process.exitCode = code
}

/** Report an error and stop the command handler via a control-flow signal. */
function fail(json: boolean, code: number, message: string): never {
  reportError(json, code, message)
  throw new ExitSignal()
}

/** Thrown to stop the CLI after the exit code is set. */
class ExitSignal {}

function shortRev(revision: string): string {
  return revision.slice(0, 12)
}

/** Compile-time version injected by the SEA build (esbuild define). */
declare const __RIN_VERSION__: string | undefined

/** Compile-time agent guide injected by the SEA build (esbuild define). */
declare const __RIN_GUIDE__: string | undefined

/** Read the package version: injected at SEA build time, else package.json. */
function readPackageVersion(): string {
  if (typeof __RIN_VERSION__ === 'string' && __RIN_VERSION__ !== '') return __RIN_VERSION__
  try {
    const path = join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json')
    const parsed: { version?: string } = JSON.parse(readFileSync(path, 'utf8'))
    return parsed.version ?? '0.0.0'
  } catch {
    return '0.0.0'
  }
}

/** The full agent guide: embedded in the SEA exe, or read from docs/. */
function readGuide(): string {
  if (typeof __RIN_GUIDE__ === 'string' && __RIN_GUIDE__ !== '') return __RIN_GUIDE__
  try {
    const path = join(dirname(fileURLToPath(import.meta.url)), '..', 'docs', 'AGENT-GUIDE.md')
    return readFileSync(path, 'utf8')
  } catch {
    return 'rin guide unavailable — see docs/AGENT-GUIDE.md'
  }
}

/** Read all of stdin as UTF-8 (used for `remember` content). */
async function readStdin(): Promise<string> {
  let text = ''
  for await (const chunk of process.stdin) text += chunk.toString()
  return text
}

/** Resolve the workspace argument for service calls. */
function workspaceOf(scope: MemoryScope): string | undefined {
  return scope === 'workspace' ? CWD : undefined
}

/** Build the command context shared by all handlers. */
function makeContext(
  service: MemoryService,
  git: GitBackend,
  parsed: { json: boolean; scope?: MemoryScope; options: Record<string, string>; flags: Set<string> },
): CommandContext {
  const scope = parsed.scope ?? 'workspace'
  return {
    service,
    git,
    json: parsed.json,
    scope,
    explicitScope: parsed.scope !== undefined,
    options: parsed.options,
    flags: parsed.flags,
    workspace: CWD,
    out: (human, data) => out(parsed.json, human, data),
    workspaceOf: () => workspaceOf(scope),
    fail: (message, code = EXIT_FAILURE) => fail(parsed.json, code, message),
  }
}

async function cmdRemember(ctx: CommandContext, args: readonly string[]): Promise<void> {
  const id = args[0]
  if (id === undefined) fail(ctx.json, EXIT_USAGE, 'remember requires a node id')
  const title = ctx.options.title ?? id
  let content = ctx.options.content
  if (content === undefined) {
    if (process.stdin.isTTY === true) {
      fail(ctx.json, EXIT_USAGE, 'remember content: pass --content <text> or pipe it via stdin')
    }
    content = await readStdin()
  }
  if (content.trim() === '') fail(ctx.json, EXIT_USAGE, 'remember content must not be empty')
  // Agent-friendliness: agents often copy a template containing a literal
  // backslash-n (e.g. `目标: …\n进度: …`) into --content; turn those into
  // real newlines so handoffs and structured notes stay readable.
  content = content.replace(/\\n/g, '\n')
  // Memory web edges: `--related` merges the named ids into the body's
  // trailing 相关记忆 line. Targets are existence-checked first; dangling ids
  // are still written (forward references are legal) but warned in the hints.
  const danglingRelated: string[] = []
  const relatedRaw = ctx.options.related
  if (relatedRaw !== undefined) {
    const relatedIds = parseRelatedIds(`相关记忆: ${relatedRaw}`)
    if (relatedIds.length === 0) {
      fail(ctx.json, EXIT_USAGE, 'remember --related requires at least one node id (comma separated)')
    }
    for (const relatedId of relatedIds) {
      const target = await ctx.service.read(ctx.scope, workspaceOf(ctx.scope), relatedId)
      if (target === undefined) danglingRelated.push(relatedId)
    }
    content = appendRelatedIds(content, relatedIds)
  }
  const result = await ctx.service.remember(ctx.scope, workspaceOf(ctx.scope), {
    id,
    title,
    content,
    message: ctx.options.message,
  })
  // Duplicate pressure hints, computed against the catalogue AFTER the write.
  const known = await ctx.service.list(ctx.scope, workspaceOf(ctx.scope))
  const hints: RememberHints = {
    similar: similarIds(known, id),
    variants: variantIds(known, id),
    danglingRelated,
  }
  out(
    ctx.json,
    () => `${renderRememberHints(`saved ${id} (${result.timeline[0]?.revision === undefined ? '?' : shortRev(result.timeline[0]!.revision)})`, hints)}`,
    { ...result, hints },
  )
}

/**
 * Append the post-write hint blocks to a remember's success line: duplicate
 * siblings, `-`/`/` spelling twins, and dangling --related targets. Every
 * block is conditional; a hint-free write renders exactly like v1.
 */
function renderRememberHints(line: string, hints: RememberHints): string {
  let text = line
  if (hints.similar.length > 0) {
    text += `\n\n同目录下已有记忆（同主题请用相同 id 更新而非新建）：\n${hints.similar.map(sibling => `- ${sibling}`).join('\n')}`
  }
  if (hints.variants.length > 0) {
    text += `\n\n警告：已存在仅 / 与 - 拼写不同的疑似同主题记忆，先确认正身 id（用相同 id 更新），必要时把内容合并到正身后 remove 本副本：\n${hints.variants.map(variant => `- ${variant}`).join('\n')}`
  }
  if (hints.danglingRelated.length > 0) {
    text += `\n\n提示：以下关联 id 当前不存在（关联边已写入，邻居可后补）：\n${hints.danglingRelated.map(missing => `- ${missing}`).join('\n')}`
  }
  return text
}

async function cmdRead(ctx: CommandContext, args: readonly string[]): Promise<void> {
  const id = args[0]
  if (id === undefined) fail(ctx.json, EXIT_USAGE, 'read requires a node id')
  const found = await ctx.service.read(ctx.scope, workspaceOf(ctx.scope), id)
  if (found === undefined) fail(ctx.json, EXIT_FAILURE, `no memory "${id}"`)
  // Memory web, forward one hop: resolve the ids on the node's 相关记忆 line
  // to their titles. A dangling edge stays listed, marked missing.
  const related: RelatedNode[] = []
  for (const relatedId of parseRelatedIds(found.node.content)) {
    const neighbor = await ctx.service.read(ctx.scope, workspaceOf(ctx.scope), relatedId)
    related.push(neighbor === undefined ? { id: relatedId } : { id: relatedId, title: neighbor.node.title })
  }
  out(
    ctx.json,
    () => {
      let text = `# ${found.node.title}\n\n${found.node.content}`
      if (related.length > 0) {
        text += `\n\n## 关联\n\n${related.map(entry => entry.title === undefined ? `- ${entry.id}（缺失）` : `- ${entry.id} — ${entry.title}`).join('\n')}`
      }
      return text
    },
    { ...found, related },
  )
}

async function cmdList(ctx: CommandContext): Promise<void> {
  const ids = await ctx.service.list(ctx.scope, workspaceOf(ctx.scope), ctx.options.prefix)
  if (ids.length === 0) {
    if (ctx.json) process.stdout.write('[]\n')
    return
  }
  out(ctx.json, () => ids.join('\n'), ids)
}

async function cmdSearch(ctx: CommandContext, args: readonly string[]): Promise<void> {
  const query = args[0]
  if (query === undefined || query === '') fail(ctx.json, EXIT_USAGE, 'search requires a query')
  if (!ctx.explicitScope) {
    // default: search the whole ancestor chain + central store
    const found = await ctx.service.searchChain(CWD, query)
    if (found.length === 0) return
    if (ctx.json) {
      out(ctx.json, () => '', found.map(entry => ({ store: entry.store, hits: entry.hits })))
      return
    }
    const lines: string[] = []
    for (const entry of found) {
      lines.push(entry.store)
      for (const hit of entry.hits) lines.push(formatHit(hit))
    }
    process.stdout.write(`${lines.join('\n')}\n`)
    return
  }
  const hits = await ctx.service.search(ctx.scope, workspaceOf(ctx.scope), query)
  out(ctx.json, () => hits.map(formatHit).join('\n'), hits)
}

function formatHit(hit: SearchHit): string {
  return `  ${hit.id} (${hit.matchCount}): ${hit.snippet}`
}

async function cmdTimeline(ctx: CommandContext, args: readonly string[]): Promise<void> {
  const id = args[0]
  if (id === undefined) fail(ctx.json, EXIT_USAGE, 'timeline requires a node id')
  const entries = await ctx.service.timeline(ctx.scope, workspaceOf(ctx.scope), id)
  out(
    ctx.json,
    () => entries.map(entry => `${shortRev(entry.revision)}  ${entry.at}  ${entry.action}  ${entry.message}`).join('\n'),
    entries,
  )
}

async function cmdBranch(ctx: CommandContext, args: readonly string[]): Promise<void> {
  if (ctx.flags.has('current')) {
    const current = await ctx.service.currentBranch(ctx.scope, workspaceOf(ctx.scope))
    out(ctx.json, () => current ?? '(none)', current ?? null)
    return
  }
  const name = args[0]
  if (name === undefined) fail(ctx.json, EXIT_USAGE, 'branch requires a name, or use --current')
  const result = await ctx.service.branch(ctx.scope, workspaceOf(ctx.scope), name)
  out(ctx.json, () => `on ${result.branch}`, result)
}

async function cmdBranches(ctx: CommandContext): Promise<void> {
  const names = await ctx.service.listBranches(ctx.scope, workspaceOf(ctx.scope))
  if (names.length === 0) {
    if (ctx.json) process.stdout.write('[]\n')
    return
  }
  out(ctx.json, () => names.join('\n'), names)
}

async function cmdCheckout(ctx: CommandContext, args: readonly string[]): Promise<void> {
  const name = args[0]
  if (name === undefined) fail(ctx.json, EXIT_USAGE, 'checkout requires a branch name')
  const result = await ctx.service.checkout(ctx.scope, workspaceOf(ctx.scope), name)
  out(ctx.json, () => `on ${result.branch}`, result)
}

async function cmdMerge(ctx: CommandContext, args: readonly string[]): Promise<void> {
  const from = args[0]
  if (from === undefined) fail(ctx.json, EXIT_USAGE, 'merge requires a branch name')
  const strategy = ctx.flags.has('theirs') ? 'theirs' : ctx.flags.has('ours') ? 'ours' : undefined
  const result = await ctx.service.merge(ctx.scope, workspaceOf(ctx.scope), from, strategy)
  const render = (r: MergeResult): string => {
    const lines: string[] = []
    if (r.merged.length > 0) lines.push(`merged: ${r.merged.join(', ')}`)
    for (const conflict of r.conflicts) lines.push(`conflict: ${conflict.id}`)
    if (lines.length === 0) lines.push('nothing to merge')
    return lines.join('\n')
  }
  out(ctx.json, () => render(result), result)
}

async function cmdArchive(ctx: CommandContext, args: readonly string[]): Promise<void> {
  const id = args[0]
  if (id === undefined) fail(ctx.json, EXIT_USAGE, 'archive requires a node id')
  const result = await ctx.service.archive(ctx.scope, workspaceOf(ctx.scope), id)
  out(ctx.json, () => `archived ${id} → ${result.id}`, result)
}

async function cmdUnarchive(ctx: CommandContext, args: readonly string[]): Promise<void> {
  const id = args[0]
  if (id === undefined) fail(ctx.json, EXIT_USAGE, 'unarchive requires a node id')
  const result = await ctx.service.unarchive(ctx.scope, workspaceOf(ctx.scope), id)
  out(ctx.json, () => `restored ${result.id}`, result)
}

async function cmdRemove(ctx: CommandContext, args: readonly string[]): Promise<void> {
  const id = args[0]
  if (id === undefined) fail(ctx.json, EXIT_USAGE, 'remove requires a node id')
  await ctx.service.remove(ctx.scope, workspaceOf(ctx.scope), id)
  out(ctx.json, () => `removed ${id}`, { removed: id })
}

async function cmdLog(ctx: CommandContext): Promise<void> {
  const dir = await storeDirOf(ctx)
  const entries = await ctx.git.logAll(dir)
  if (entries.length === 0) {
    if (ctx.json) process.stdout.write('[]\n')
    return
  }
  out(
    ctx.json,
    () => entries.map(entry => `${shortRev(entry.revision)}  ${entry.at}  ${entry.message}`).join('\n'),
    entries,
  )
}

async function cmdDiff(ctx: CommandContext, args: readonly string[]): Promise<void> {
  const id = args[0]
  if (id === undefined) fail(ctx.json, EXIT_USAGE, 'diff requires a node id')
  const dir = await storeDirOf(ctx)
  const entries = await ctx.service.timeline(ctx.scope, workspaceOf(ctx.scope), id)
  if (entries.length === 0) fail(ctx.json, EXIT_FAILURE, `no memory "${id}"`)
  if (entries.length < 2) {
    out(ctx.json, () => `${id}: created once, nothing to diff`, { id, diff: '' })
    return
  }
  const from = entries[1]!.revision
  const diff = await ctx.git.diffFile(dir, `${id}.md`, from, 'HEAD')
  out(ctx.json, () => diff ?? '', { id, diff: diff ?? '' })
}

/** `rin revert <id> --to <revision>` — restore a memory to a past revision. */
async function cmdRevert(ctx: CommandContext, args: readonly string[]): Promise<void> {
  const id = args[0]
  const revision = ctx.options.to
  if (id === undefined || revision === undefined) {
    fail(ctx.json, EXIT_USAGE, 'revert requires <id> and --to <revision>')
  }
  const result = await ctx.service.revert(ctx.scope, ctx.workspaceOf(), id, revision)
  out(
    ctx.json,
    () => `reverted ${id} to ${shortRev(revision)} (now ${result.timeline[0]?.revision === undefined ? '?' : shortRev(result.timeline[0]!.revision)})`,
    result,
  )
}

/** The store directory for the context's scope (workspace = cwd). */
async function storeDirOf(ctx: CommandContext): Promise<string> {
  return ctx.service.storeDirOf(ctx.scope, ctx.workspaceOf())
}

async function cmdInit(ctx: CommandContext): Promise<void> {
  const dir = await ctx.service.ensureStore(ctx.scope, ctx.workspaceOf())
  // Also initialize a code git repository for the project by default, so an
  // agent that runs `rin init` gets memory + code version control in one
  // step. Use --memory-only to skip the code repo.
  let codeRepo: string | undefined
  if (ctx.scope !== 'central' && !ctx.flags.has('memory-only')) {
    const gitBinary = (await resolveGitBinary()) ?? 'git'
    const inside = await runGitCwd(gitBinary, ['rev-parse', '--is-inside-work-tree'])
    if (inside !== 'true') {
      const initCode = await runGitInherit(gitBinary, ['init'])
      if (initCode !== 0) {
        process.stderr.write('rin: warning: git init for the code repository failed\n')
      }
    }
    const repoRoot = await runGitCwd(gitBinary, ['rev-parse', '--show-toplevel'])
    if (repoRoot !== undefined) {
      await ensureMemoryIgnored(gitBinary, repoRoot)
      codeRepo = repoRoot
    }
  }
  // Write an AGENTS.md project convention file (loaded automatically by
  // Claude Code / Cursor / Copilot etc. every session) so agents get the rin
  // memory workflow at the architecture level — the closest thing to the
  // harness front-end for standalone agent software.
  let agentsMode: 'created' | 'appended' | 'present' | undefined
  if (ctx.scope !== 'central') {
    const agentsFile = join(CWD, 'AGENTS.md')
    try {
      if (!existsSync(agentsFile)) {
        writeFileSync(agentsFile, agentsTemplate(), 'utf8')
        agentsMode = 'created'
      } else {
        const existing = readFileSync(agentsFile, 'utf8')
        if (!existing.includes(RIN_BEGIN)) {
          // Pre-existing convention file: append the rin section instead of
          // skipping, so adopting rin never requires hand-editing.
          const base = existing.endsWith('\n') ? existing : `${existing}\n`
          writeFileSync(agentsFile, `${base}\n${agentsTemplate(true)}`, 'utf8')
          agentsMode = 'appended'
        } else {
          agentsMode = 'present'
        }
      }
    } catch {
      // best-effort; the guide + status nudges still work without it
    }
  }
  if (ctx.json) {
    out(ctx.json, () => '', { store: dir, codeRepo, agents: join(CWD, 'AGENTS.md'), agentsMode: agentsMode ?? null })
    return
  }
  process.stdout.write(`initialized memory store: ${dir}\n`)
  if (codeRepo !== undefined) process.stdout.write(`initialized code repo: ${codeRepo}\n`)
  const agentsNote = agentsMode === 'appended' ? ' (appended the rin section)' : agentsMode === 'present' ? ' (already configured)' : ''
  process.stdout.write(`agents convention: ${join(CWD, 'AGENTS.md')}${agentsNote}\n`)
  process.stdout.write('next: record the first memory with `rin remember <id> -t <标题> --content <内容>`\n')
  process.stdout.write('      or run `rin status` to see the project memory overview\n')
}

/** Marker pair wrapping the rin section inside an AGENTS.md, so `rin init`
 * can detect an earlier configuration and never append twice. */
const RIN_BEGIN = '<!-- rin:begin -->'
const RIN_END = '<!-- rin:end -->'

/** The AGENTS.md convention template (auto-loaded by agent software).
 * Deliberately a minimal index: two hard rules + where details live. Wrapped
 * in marker comments; `appendix` demotes the heading for the appended-to-an-
 * existing-file form. */
function agentsTemplate(appendix = false): string {
  const heading = appendix ? '##' : '#'
  return [
    RIN_BEGIN,
    `${heading} 项目约定 — rin 记忆系统`,
    '',
    '本项目使用 **rin**（跨会话、跨 agent 的记忆系统）。两条硬规则：',
    '',
    '1. **经验进 memory**：进展、决策、结论、坑都 `rin remember <id> -t <标题> --content <内容>` 沉淀；',
    '   写入前先 `rin search <关键词>` 查重，同主题用相同 id 更新，不要散成多条。',
    '2. **脚本值得留必须登记**：临时脚本放 `.tmp/`（随时可删）；值得长期保留就',
    '   `rin script add <路径>` 登记进 `.rin-scripts/`——登记即升格，不登记即临时。',
    '',
    '会话开始先跑 `rin status`；有交接单先 `rin read handoff/<任务>` 衔接。',
    '',
    '详情跑 `rin guide`。',
    RIN_END,
    '',
  ].join('\n')
}

/**
 * `rin status` — the project memory overview, the "git status" of memories.
 * This is the entry point that keeps agents inside the memory workflow even
 * without a harness front-end: memory count, recent activity, open handoffs,
 * current branch, a script-library health digest, loose temp scripts, and a
 * gentle nudge on what to do next. The two script sections stay silent when
 * there is nothing to report.
 */
async function cmdStatus(ctx: CommandContext): Promise<void> {
  const store = await storeDirOf(ctx)
  const ids = await ctx.service.list(ctx.scope, ctx.workspaceOf())
  const handoffIds = ids.filter(id => id.startsWith('handoff/'))
  // Completed handoffs (title contains "已完成") are explicit state, not
  // pickup candidates — the same rule the harness memory-context applies.
  const handoffs: string[] = []
  const completedHandoffs: string[] = []
  for (const id of handoffIds) {
    const found = await ctx.service.read(ctx.scope, ctx.workspaceOf(), id)
    if (found === undefined) continue
    if (found.node.title.includes('已完成')) completedHandoffs.push(id)
    else handoffs.push(id)
  }
  const branch = await ctx.service.currentBranch(ctx.scope, ctx.workspaceOf())
  const log = await ctx.git.logAll(store)
  const recent = log.slice(0, 5).map(entry => ({ at: entry.at, message: entry.message }))
  // 开工体检 · 脚本节：登记数、库内脏改、从未 verify —— 拉取模型，每次如实报全量。
  const scriptStore = new ScriptStore(ctx.git, join(CWD, SCRIPTS_DIR))
  const { entries: scriptEntries, problems: scriptProblems } = await scriptStore.health()
  const dirtyScripts = scriptProblems.filter(problem => problem.issue.includes('未提交改动')).length
  let neverVerified = 0
  for (const entry of scriptEntries) {
    if ((await scriptStore.verifies(entry.id, 1)).length === 0) neverVerified += 1
  }
  // 开工体检 · 临时区节：.tmp 下散落的脚本文件（不在库内的）点名。
  const tempScripts = await looseTempScripts(CWD, scriptEntries)
  if (ctx.json) {
    out(ctx.json, () => '', {
      store,
      memoryCount: ids.length,
      handoffs,
      completedHandoffs,
      branch: branch ?? null,
      recent,
      scripts: {
        total: scriptEntries.length,
        dirty: dirtyScripts,
        neverVerified,
        problems: scriptProblems,
      },
      tempScripts,
    })
    return
  }
  process.stdout.write(`rin status — ${CWD}\n`)
  process.stdout.write(`记忆: ${ids.length} 条${handoffIds.length > 0 ? `（含 ${handoffIds.length} 条交接单）` : ''}\n`)
  if (branch !== undefined) process.stdout.write(`分支: ${branch}\n`)
  if (recent.length > 0) {
    process.stdout.write('最近动态:\n')
    for (const entry of recent) {
      const short = entry.message.length > 60 ? `${entry.message.slice(0, 60)}…` : entry.message
      process.stdout.write(`  ${entry.at.slice(0, 16).replace('T', ' ')}  ${short}\n`)
    }
  }
  if (handoffs.length > 0) {
    process.stdout.write('交接单（建议先衔接）:\n')
    for (const id of handoffs) process.stdout.write(`  ${id}\n`)
  }
  if (completedHandoffs.length > 0) {
    process.stdout.write(`已完成交接单 ${completedHandoffs.length} 条（不列入衔接建议，可 rin list archive/ 找回归档）\n`)
  }
  if (scriptEntries.length > 0) {
    const parts: string[] = []
    if (dirtyScripts > 0) parts.push(`${dirtyScripts} 个库内脏改`)
    if (neverVerified > 0) parts.push(`${neverVerified} 个从未 verify`)
    process.stdout.write(`脚本: 登记 ${scriptEntries.length} 个${parts.length > 0 ? `（${parts.join(' / ')}）` : ''}\n`)
    for (const problem of scriptProblems) process.stdout.write(`  ${problem.id}: ${problem.issue}\n`)
  }
  if (tempScripts.length > 0) {
    process.stdout.write(`临时区: ${tempScripts.length} 个未登记脚本\n`)
    for (const name of tempScripts) process.stdout.write(`  ${name}\n`)
  }
  process.stdout.write('建议: 新会话先 `rin read <交接单>` 衔接，或 `rin list` 浏览全部记忆\n')
}

/**
 * Script-extension files anywhere under `<workspace>/.tmp` (recursive, so the
 * conventional `.tmp/scripts/` layout is covered) that have no library copy
 * under the same id + extension — the "promote or delete" candidates for the
 * status report.
 */
async function looseTempScripts(workspace: string, entries: readonly ScriptEntry[]): Promise<string[]> {
  const tmpDir = join(workspace, '.tmp')
  let names: string[]
  try {
    names = await readdir(tmpDir, { recursive: true })
  } catch {
    return []
  }
  const known = new Set(entries.map(entry => `${entry.id}${entry.ext}`))
  const loose: string[] = []
  for (const rel of names.sort()) {
    if (!(await stat(join(tmpDir, rel)).then(info => info.isFile()).catch(() => false))) continue
    const base = basename(rel)
    const dot = base.lastIndexOf('.')
    const ext = dot < 0 ? '' : base.slice(dot).toLowerCase()
    if (!(SCRIPT_EXTENSIONS as readonly string[]).includes(ext)) continue
    // dot >= 0 here: the extension whitelist already rejected extension-less files
    if (known.has(base)) continue
    loose.push(`.tmp/${rel.split(sep).join('/')}`)
  }
  return loose
}

/** Run git in cwd with inherited stdio; returns the exit code. */
async function runGitInherit(gitBinary: string, args: readonly string[]): Promise<number | null> {
  return new Promise(resolve => {
    const child = spawn(gitBinary, [...args], { cwd: CWD, stdio: 'inherit', windowsHide: true })
    child.on('error', () => resolve(1))
    child.on('close', resolve)
  })
}

async function cmdScope(ctx: CommandContext): Promise<void> {
  const stores = await ctx.service.ancestorStores(CWD)
  const central = ctx.service.centralRoot()
  const chain: ChainStore[] = stores.map(store => ({ store, ids: [] }))
  if (ctx.json) {
    const entries = [
      ...chain.map(store => ({ store: store.store, kind: 'workspace' as const })),
      { store: central, kind: 'central' as const },
    ]
    out(ctx.json, () => '', entries)
    return
  }
  const lines = chain.map(store => store.store)
  lines.push(central)
  process.stdout.write(`${lines.join('\n')}\n`)
}

/**
 * `rin git <args...>` — run the embedded portable git with args passed
 * through verbatim. Lets any machine use rin.exe as a git for project code
 * without installing git (or Node). Git's own output contract (stdout/stderr/
 * exit code) is preserved.
 *
 * PRIVACY GUARD: memory stores (`.dsh-memory`) must never leak into a code
 * repository that may be pushed to a public remote. Before `add`, the code
 * repo's .gitignore is made to ignore `.dsh-memory/`; before `push`, any
 * already-tracked memory file is detected and the push is refused.
 */
async function cmdGit(ctx: CommandContext, args: readonly string[]): Promise<void> {
  // undefined from resolveGitBinary means "rely on git on PATH".
  const gitBinary = (await resolveGitBinary()) ?? 'git'
  // The git subcommand: the first non-option argument, skipping value-taking
  // options (`-c <name>=<value>`, `-C <dir>`, …) whose values are not
  // subcommands.
  let sub: string | undefined
  const valueOptions = new Set(['-c', '-C', '--git-dir', '--work-tree'])
  for (let index = 0; index < args.length; index++) {
    const token = args[index]!
    if (valueOptions.has(token)) {
      index += 1
      continue
    }
    if (!token.startsWith('-')) {
      sub = token
      break
    }
  }

  // Locate the code repository root containing cwd (empty when not in a repo).
  const repoRoot = await runGitCwd(gitBinary, ['rev-parse', '--show-toplevel'])

  if (sub === 'add' && repoRoot !== undefined) {
    await ensureMemoryIgnored(gitBinary, repoRoot)
  }
  if (sub === 'push' && repoRoot !== undefined) {
    const tracked = await runGitCwd(gitBinary, ['ls-files'])
    if (tracked !== undefined && tracked.split('\n').some(path => /(^|\/)(\.rin|\.dsh-memory)\//.test(path))) {
      fail(
        ctx.json,
        EXIT_FAILURE,
        'refusing to push: memory files (.rin/ or .dsh-memory/) are tracked by this code repository — ' +
        'remove them first (rin git rm -r --cached .rin .dsh-memory), then retry',
      )
    }
  }

  const code = await new Promise<number | null>(resolvePromise => {
    const child = spawn(gitBinary, [...args], { stdio: 'inherit', windowsHide: true })
    child.on('error', error => {
      process.stderr.write(`rin: failed to start git (${gitBinary}): ${error.message}\n`)
      resolvePromise(1)
    })
    child.on('close', resolvePromise)
  })
  process.exitCode = code ?? 1
  // Nudge: after a successful commit, remind the agent to also record memory.
  // writeSync guarantees the hint lands before the process exits (an async
  // stderr.write can be dropped once the event loop drains).
  if (sub === 'commit' && code === 0) {
    writeSync(2, '✓ committed. 别忘了沉淀记忆: rin remember <id> -t <标题> --content <内容>\n')
  }
}

/** Run git in cwd, capturing stdout; undefined on failure. */
async function runGitCwd(gitBinary: string, args: readonly string[]): Promise<string | undefined> {
  return new Promise(resolve => {
    const child = spawn(gitBinary, [...args], { cwd: CWD, windowsHide: true })
    let stdout = ''
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString() })
    child.stderr.resume()
    child.on('error', () => resolve(undefined))
    child.on('close', code => resolve(code === 0 ? stdout.trim() : undefined))
  })
}

/**
 * Make the code repository at `repoRoot` ignore the memory stores
 * (`.rin/`, legacy `.dsh-memory/`) and the script repository
 * (`.rin-scripts/` — it owns its own git history), appending missing
 * patterns to its .gitignore.
 */
async function ensureMemoryIgnored(gitBinary: string, repoRoot: string): Promise<void> {
  try {
    const ignorePath = join(repoRoot, '.gitignore')
    let content = ''
    try {
      content = readFileSync(ignorePath, 'utf8')
    } catch {
      // no .gitignore yet
    }
    const lines = content.split(/\r?\n/)
    for (const pattern of ['.rin/', '.dsh-memory/', '.rin-scripts/']) {
      const bare = pattern.replace(/\/$/, '')
      const already = lines.some(line => line.trim() === bare || line.trim() === pattern)
      if (!already) {
        content = `${content === '' ? '' : '\n'}${pattern}\n${content}`
      }
    }
    writeFileSync(ignorePath, content, 'utf8')
  } catch {
    // best-effort: the push guard still backstops tracked memory files
  }
}

/** Dispatch a parsed command line to its handler. */
async function dispatch(ctx: CommandContext, command: string, args: readonly string[]): Promise<void> {
  switch (command) {
    case 'remember': return cmdRemember(ctx, args)
    case 'read': return cmdRead(ctx, args)
    case 'list': return cmdList(ctx)
    case 'search': return cmdSearch(ctx, args)
    case 'timeline': return cmdTimeline(ctx, args)
    case 'branch': return cmdBranch(ctx, args)
    case 'branches': return cmdBranches(ctx)
    case 'checkout': return cmdCheckout(ctx, args)
    case 'merge': return cmdMerge(ctx, args)
    case 'archive': return cmdArchive(ctx, args)
    case 'unarchive': return cmdUnarchive(ctx, args)
    case 'remove': return cmdRemove(ctx, args)
    case 'log': return cmdLog(ctx)
    case 'diff': return cmdDiff(ctx, args)
    case 'revert': return cmdRevert(ctx, args)
    case 'init': return cmdInit(ctx)
    case 'status': return cmdStatus(ctx)
    case 'scope': return cmdScope(ctx)
    case 'git': return cmdGit(ctx, args)
    case 'script': return cmdScript(ctx, args)
    case 'scripts': return cmdScript(ctx, [])
    case 'guide': process.stdout.write(`${readGuide()}\n`); return
    case 'help': process.stdout.write(`${USAGE}\n`); return
    case 'version': process.stdout.write(`${VERSION}\n`); return
    default: fail(ctx.json, EXIT_USAGE, `unknown command "${command}" — run "rin help"`)
  }
}

/**
 * The CLI entry point. Exported (instead of a bare top-level `await main()`)
 * so the SEA bundle can call it from a CommonJS-compatible wrapper.
 */
export async function runCli(): Promise<void> {
  let parsed: ParsedArgs
  try {
    parsed = parseArgs(process.argv.slice(2))
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    process.stderr.write(`rin: ${message}\n`)
    process.exitCode = EXIT_USAGE
    return
  }
  if (parsed.version) {
    process.stdout.write(`${VERSION}\n`)
    return
  }
  if (parsed.help || parsed.command === undefined) {
    process.stdout.write(`${USAGE}\n`)
    return
  }
  const gitBinary = await resolveGitBinary()
  const git = new GitBackend(createNodeSpawn(), gitBinary)
  const service = new MemoryService(git, {
    centralRoot: parsed.central,
  })
  const ctx = makeContext(service, git, parsed)
  try {
    await dispatch(ctx, parsed.command, parsed.positional)
  } catch (error) {
    if (error instanceof ExitSignal) return
    const message = error instanceof Error ? error.message : String(error)
    reportError(parsed.json, EXIT_FAILURE, message)
  }
}

// Auto-run when this file is the entry point (node src/cli.ts, the npm bin
// shim, and the test suite's spawns) — but NOT inside the SEA bundle, where
// src/sea-entry.ts calls runCli() explicitly.
import { pathToFileURL } from 'node:url'
if (process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url) {
  void runCli()
}
