// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * `rin script` — manage the project script repository (`<project>/.rin-scripts/`).
 *
 * Scripts live as real files in their own git repository, promoted by
 * registration: `add` copies the file in and commits it (unregistered files
 * stay temporary); every later operation works on the LIBRARY copy, so the
 * original may be deleted freely. Each file self-describes via its comment
 * header (目的/用法/期望/覆盖) — see script-store.ts for the parsing rules.
 *
 * Subcommands:
 *   add     copy a script into the library (header-checked) and commit
 *   list    catalog built from headers: id / purpose / last verification
 *   show    header + recent verifications + dirty flag
 *   run     execute the library copy verbatim — stdio inherited, zero writes
 *   verify  run, then append `{time, exitCode, head}` to the audit log and commit
 *   rm      delete the script and its verify log, committed
 *   refresh library health: header errors + uncommitted changes
 *
 * @module rin/script-cmd
 */

import { spawn } from 'node:child_process'
import { readFile, stat, writeFile } from 'node:fs/promises'
import { basename, join, relative, resolve } from 'node:path'

import { resolveGitBinary } from './git-backend.ts'
import type { CommandContext } from './cli-types.ts'
import {
  SCRIPTS_DIR,
  SCRIPT_EXTENSIONS,
  ScriptStore,
  interpretersFor,
  parseScriptHeader,
  runArgvFor,
  scriptIdError,
} from './script-store.ts'
import type { ScriptEntry, VerifyRecord } from './script-store.ts'

/** Report a script-command error (usage errors exit 2, runtime failures 1). */
function fail(ctx: CommandContext, message: string, code: 1 | 2 = 2): never {
  ctx.fail(message, code)
}

/** Dispatch `rin script <sub> [args]`. */
export async function cmdScript(ctx: CommandContext, args: readonly string[]): Promise<void> {
  const store = new ScriptStore(ctx.git, join(ctx.workspace, SCRIPTS_DIR))
  const sub = args[0]
  switch (sub) {
    case 'add': return cmdScriptAdd(ctx, store, args.slice(1))
    case 'show': return cmdScriptShow(ctx, store, args.slice(1))
    case 'run': return cmdScriptRun(ctx, store, args.slice(1), false)
    case 'verify': return cmdScriptRun(ctx, store, args.slice(1), true)
    case 'rm': return cmdScriptRemove(ctx, store, args.slice(1))
    case 'refresh': return cmdScriptRefresh(ctx, store)
    case undefined:
    case 'list': return cmdScriptList(ctx, store)
    default: fail(ctx, `unknown script subcommand "${sub}" — add | list | show | run | verify | rm | refresh`)
  }
}

/** The header template echoed when a script lacks its 目的 field. */
function headerTemplate(): string {
  return [
    '脚本头部模板（写在文件头 30 行内，注释前缀 #、//、-- 均可，冒号全半角均可）：',
    '',
    '  # 目的: 一句话说明这个脚本是干什么的',
    '  # 用法: 调用方式与参数说明',
    '  # 期望: 怎样算跑通（rin script verify 的判定依据）',
    '  # 覆盖: （可选）已验证过的场景或范围',
  ].join('\n')
}

/** Register (or re-register) one script file into the library. */
async function cmdScriptAdd(ctx: CommandContext, store: ScriptStore, args: readonly string[]): Promise<void> {
  const target = args[0]
  if (target === undefined) fail(ctx, `script add requires a script path\n\n${headerTemplate()}`)
  const abs = resolve(target!)
  const info = await stat(abs).then(value => value.isFile()).catch(() => false)
  if (!info) fail(ctx, `script not found: ${target}`)
  const fileName = basename(abs)
  const dot = fileName.lastIndexOf('.')
  const ext = dot < 0 ? '' : fileName.slice(dot).toLowerCase()
  if (!(SCRIPT_EXTENSIONS as readonly string[]).includes(ext)) {
    fail(ctx, `unsupported script extension "${ext}" — supported: ${SCRIPT_EXTENSIONS.join(' ')}`)
  }
  const id = ctx.options.id ?? fileName.slice(0, fileName.length - ext.length)
  const idProblem = scriptIdError(id)
  if (idProblem !== undefined) fail(ctx, idProblem)

  const content = await readFile(abs, 'utf8')
  if ((parseScriptHeader(content).purpose ?? '') === '') {
    fail(ctx, `script "${target}" 缺少「目的」字段，拒绝登记。\n\n${headerTemplate()}`)
  }

  const action = await store.save(id, ext, content)
  // keep the enclosing code repository from absorbing the nested script repo
  await ensureScriptsIgnored(ctx.workspace)
  const rel = relative(ctx.workspace, abs).replace(/\\/g, '/')
  const storedName = `${id}${ext}`
  const lines = [
    `${action === 'add' ? 'registered' : 'updated'} ${id} (${SCRIPTS_DIR}/${storedName})`,
    `来源备注: ${rel}`,
  ]
  if (rel.startsWith('.tmp/') || rel.startsWith('.tmp\\')) {
    lines.push(`提示：源件仍在临时区 ${rel}，长期保留请移出 .tmp/ 或以库内副本为准`)
  }
  ctx.out(() => lines.join('\n'), { id, action, storedName, source: rel })
}

/** List the library as a catalog built from parsed headers. */
async function cmdScriptList(ctx: CommandContext, store: ScriptStore): Promise<void> {
  const entries = await store.list()
  if (entries.length === 0) {
    if (ctx.json) process.stdout.write('[]\n')
    return
  }
  const rows: Array<{ id: string; purpose: string; lastVerify: string | null }> = []
  const lines: string[] = []
  for (const entry of entries) {
    const latest = (await store.verifies(entry.id, 1))[0]
    const purpose = firstSentence(entry.header.purpose ?? '')
    rows.push({ id: entry.id, purpose, lastVerify: latest?.time ?? null })
    lines.push(`${entry.id}  ${purpose}${latest === undefined ? '（从未验证）' : `（最近验证 ${shortTime(latest.time)}）`}`)
  }
  ctx.out(() => lines.join('\n'), rows)
}

/** Show one script's parsed header, last verifications, and dirty flag. */
async function cmdScriptShow(ctx: CommandContext, store: ScriptStore, args: readonly string[]): Promise<void> {
  const id = args[0]
  if (id === undefined) fail(ctx, 'script show requires a script id')
  const entry = await store.get(id)
  if (entry === undefined) fail(ctx, `no script "${id}" in ${SCRIPTS_DIR}`)
  const verifies = await store.verifies(id!, 3)
  const dirty = (await store.dirtyFiles()).includes(`${id}${entry.ext}`)
  ctx.out(
    () => {
      const lines = [`# ${entry.id}`, '', ...headerLines(entry)]
      if (verifies.length > 0) {
        lines.push('', '最近验证:')
        for (const record of verifies) {
          lines.push(`  ${shortTime(record.time)}  exit ${record.exitCode}  @ ${record.head.slice(0, 12) || '(无提交)'}`)
        }
      } else {
        lines.push('', '最近验证: 从未（rin script verify 留痕后这里会出现记录）')
      }
      lines.push(dirty ? '状态: 库内副本有未提交改动（重新 script add 提交）' : '状态: 干净')
      return lines.join('\n')
    },
    { id: entry.id, file: entry.file, header: entry.header, verifies, dirty },
  )
}

/** Render the header fields that exist, in canonical order. */
function headerLines(entry: ScriptEntry): string[] {
  const labels = [['目的', entry.header.purpose], ['用法', entry.header.usage], ['期望', entry.header.expectation], ['覆盖', entry.header.coverage]] as const
  return labels
    .filter(([, value]) => value !== undefined)
    .map(([label, value]) => `${label}: ${value}`)
}

/**
 * Run the library copy of a script. stdio is inherited, the exit code passes
 * through untouched, and — unless `record` is set — nothing anywhere is
 * written. With `record` (verify), the outcome lands in the audit log and is
 * committed; nonzero exits are recorded too, which is the point.
 */
async function cmdScriptRun(ctx: CommandContext, store: ScriptStore, args: readonly string[], record: boolean): Promise<void> {
  const id = args[0]
  if (id === undefined) fail(ctx, `script ${record ? 'verify' : 'run'} requires a script id`)
  const extra = args.slice(1)
  const entry = await store.get(id!)
  if (entry === undefined) fail(ctx, `no script "${id}" in ${SCRIPTS_DIR}`)
  const outcome = await runEntry(entry!, extra)
  if (!outcome.started) {
    fail(ctx, `failed to start any interpreter for ${entry!.file} (tried: ${interpretersFor(entry!.ext).join(', ')})`, 1)
  }
  if (!record) {
    process.exitCode = outcome.code ?? 1
    return
  }
  const audit = await store.recordVerify(id!, outcome.code ?? 1)
  process.stdout.write(`verified ${id}: exit ${audit.exitCode}（已留痕 @ ${audit.head.slice(0, 12) || ' unborn'}）\n`)
  process.exitCode = outcome.code ?? 1
}

/** One interpreter attempt: inherited stdio, collected exit code. */
function trySpawn(interpreter: string, argv: readonly string[]): Promise<{ started: boolean; code: number | null }> {
  return new Promise(resolve => {
    const child = spawn(interpreter, [...argv], { stdio: 'inherit', windowsHide: true })
    child.on('error', () => resolve({ started: false, code: null }))
    child.on('close', code => resolve({ started: true, code }))
  })
}

/** Try each candidate interpreter in order until one starts. */
async function runEntry(entry: ScriptEntry, extra: readonly string[]): Promise<{ started: boolean; code: number | null }> {
  for (const interpreter of interpretersFor(entry.ext)) {
    const attempt = await trySpawn(interpreter, runArgvFor(interpreter, entry.file, extra))
    if (attempt.started) return attempt
  }
  return { started: false, code: null }
}

/** Remove a script and its verify log (committed, history stays revertable). */
async function cmdScriptRemove(ctx: CommandContext, store: ScriptStore, args: readonly string[]): Promise<void> {
  const id = args[0]
  if (id === undefined) fail(ctx, 'script rm requires a script id')
  if (!(await store.has(id!))) fail(ctx, `no script "${id}" in ${SCRIPTS_DIR}`)
  await store.remove(id!)
  ctx.out(() => `removed ${id}（库内文件与验证日志已删，git 历史可回溯）`, { removed: id })
}

/** Library health check: header parse errors + uncommitted changes. */
async function cmdScriptRefresh(ctx: CommandContext, store: ScriptStore): Promise<void> {
  const { entries, problems } = await store.health()
  if (entries.length === 0) {
    if (ctx.json) process.stdout.write(JSON.stringify({ total: 0, problems: [] }, null, 2) + '\n')
    else process.stdout.write(`${SCRIPTS_DIR} 为空（用 rin script add 登记 第一个脚本）\n`)
    return
  }
  ctx.out(
    () => problems.length === 0
      ? `脚本库健康：${entries.length} 个脚本，头部完整、无脏改`
      : problems.map(problem => `${problem.id}: ${problem.issue}`).join('\n'),
    { total: entries.length, problems },
  )
}

/** First sentence of the 目的 field, for catalog display. */
function firstSentence(purpose: string): string {
  const trimmed = purpose.trim()
  if (trimmed === '') return '(无描述)'
  const head = trimmed.split(/[。；\n]/)[0]!.trim()
  if (head === '') return trimmed
  return head.length > 48 ? `${head.slice(0, 48)}…` : head
}

/** Compact local time rendering of an ISO timestamp. */
function shortTime(iso: string): string {
  return iso.slice(0, 16).replace('T', ' ')
}

/**
 * Best-effort: make the enclosing CODE repository ignore `.rin-scripts/`,
 * appending to its .gitignore when the pattern is absent. The script library
 * is its own repository — nesting it inside tracked code would entangle two
 * histories.
 */
export async function ensureScriptsIgnored(workspace: string): Promise<void> {
  try {
    const gitBinary = (await resolveGitBinary()) ?? 'git'
    const root = await gitCapture(gitBinary, ['rev-parse', '--show-toplevel'], workspace)
    if (root === undefined) return
    const ignorePath = join(root, '.gitignore')
    let content = ''
    try {
      content = await readFile(ignorePath, 'utf8')
    } catch {
      // no .gitignore yet
    }
    const lines = content.split(/\r?\n/)
    const already = lines.some(line => line.trim() === '.rin-scripts/' || line.trim() === '.rin-scripts')
    if (!already) {
      content = `${content === '' ? '' : '\n'}.rin-scripts/\n${content}`
      await writeFile(ignorePath, content, 'utf8')
    }
  } catch {
    // best-effort: the push guard in cli.ts backstops tracked script stores
  }
}

/** Run git capturing stdout in `cwd`; undefined on failure. */
function gitCapture(gitBinary: string, args: readonly string[], cwd: string): Promise<string | undefined> {
  return new Promise(resolve => {
    const child = spawn(gitBinary, [...args], { cwd, windowsHide: true })
    let stdout = ''
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString() })
    child.stderr.resume()
    child.on('error', () => resolve(undefined))
    child.on('close', code => resolve(code === 0 ? stdout.trim() : undefined))
  })
}
