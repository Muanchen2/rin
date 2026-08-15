// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * `rin script` — register, list, inspect, run, and refresh project scripts.
 *
 * A registration is an ordinary memory node under `scripts/<name>` whose
 * body carries the script's absolute path, size, and mtime plus a free-form
 * description. The node is written with the same remember/commit machinery,
 * so registrations get git history, full-text search, and archiving for free
 * and stay readable by the harness memory tool. The script FILE itself is
 * never copied or modified; `run` locates it via the registered path and
 * executes it with an interpreter chosen by extension.
 *
 * @module rin/script-cmd
 */

import { spawn } from 'node:child_process'
import { stat } from 'node:fs/promises'
import { basename, relative, resolve } from 'node:path'

import type { CommandContext } from './cli-types.ts'

const PREFIX = 'scripts/'

/** Report a script-command error (usage errors exit 2, runtime failures 1). */
function fail(ctx: CommandContext, message: string, code: 1 | 2 = 2): never {
  ctx.fail(message, code)
}

/** Dispatch `rin script <sub> [args]`. */
export async function cmdScript(ctx: CommandContext, args: readonly string[]): Promise<void> {
  const sub = args[0]
  switch (sub) {
    case 'add': return cmdScriptAdd(ctx, args.slice(1))
    case 'show': return cmdScriptShow(ctx, args.slice(1))
    case 'run': return cmdScriptRun(ctx, args.slice(1))
    case 'rm': return cmdScriptRemove(ctx, args.slice(1))
    case 'refresh': return cmdScriptRefresh(ctx)
    case undefined:
    case 'list': return cmdScriptList(ctx)
    default: fail(ctx, `unknown script subcommand "${sub}" — add | list | show | run | rm | refresh`)
  }
}

/** Register (or re-register) one script file. */
async function cmdScriptAdd(ctx: CommandContext, args: readonly string[]): Promise<void> {
  const target = args[0]
  if (target === undefined) fail(ctx, 'script add requires a script path')
  const abs = resolve(target)
  let info
  try {
    info = await stat(abs)
  } catch {
    fail(ctx, `script not found: ${target}`)
  }
  if (!info.isFile()) fail(ctx, `not a file: ${target}`)
  const rel = relative(ctx.workspace, abs)
  const idBase = rel
    .replace(/\\/g, '/')
    .replace(/^scripts\//, '')
    .replace(/\.(ts|js|mjs|cjs|py|ps1|sh|bat|cmd)$/i, '')
  const id = `${PREFIX}${idBase}`
  const title = ctx.options.title ?? basename(abs)
  const description = ctx.options.description
  const content = [
    `路径: ${abs}`,
    `相对: ${rel}`,
    `大小: ${info.size}`,
    `修改时间: ${info.mtime.toISOString()}`,
    description === undefined ? '' : `描述: ${description}`,
  ].filter(line => line !== '').join('\n')
  const result = await ctx.service.remember(ctx.scope, ctx.workspaceOf(), {
    id,
    title,
    content,
    message: ctx.options.message ?? `script: register ${idBase}`,
  })
  ctx.out(() => `registered ${id}`, { id, title: result.node.title })
}

/** List registered script names (without the `scripts/` prefix). */
async function cmdScriptList(ctx: CommandContext): Promise<void> {
  const ids = await ctx.service.list(ctx.scope, ctx.workspaceOf(), PREFIX)
  const names = ids.map(id => id.slice(PREFIX.length))
  if (names.length === 0) {
    if (ctx.json) process.stdout.write('[]\n')
    return
  }
  ctx.out(() => names.join('\n'), names)
}

/** Show one registration plus the file's current on-disk status. */
async function cmdScriptShow(ctx: CommandContext, args: readonly string[]): Promise<void> {
  const name = args[0]
  if (name === undefined) fail(ctx, 'script show requires a script name')
  const id = `${PREFIX}${name}`
  const found = await ctx.service.read(ctx.scope, ctx.workspaceOf(), id)
  if (found === undefined) fail(ctx, `no registered script "${name}"`)
  const filePath = scriptPathOf(found.node.content)
  let status: 'ok' | 'missing' | 'no-path' = 'no-path'
  let currentSize: number | undefined
  let currentMtime: string | undefined
  if (filePath !== undefined) {
    try {
      const info = await stat(filePath)
      status = info.isFile() ? 'ok' : 'missing'
      if (status === 'ok') {
        currentSize = info.size
        currentMtime = info.mtime.toISOString()
      }
    } catch {
      status = 'missing'
    }
  }
  ctx.out(
    () => `# ${found.node.title}\n\n${found.node.content}\n状态: ${status}`,
    { node: found.node, status, currentSize, currentMtime },
  )
}

/** Run a registered script with an extension-appropriate interpreter. */
async function cmdScriptRun(ctx: CommandContext, args: readonly string[]): Promise<void> {
  const name = args[0]
  if (name === undefined) fail(ctx, 'script run requires a script name')
  const extra = args.slice(1)
  const id = `${PREFIX}${name}`
  const found = await ctx.service.read(ctx.scope, ctx.workspaceOf(), id)
  if (found === undefined) fail(ctx, `no registered script "${name}"`)
  const filePath = scriptPathOf(found.node.content)
  if (filePath === undefined) fail(ctx, `script "${name}" has no path on record`)
  try {
    const info = await stat(filePath)
    if (!info.isFile()) fail(ctx, `not a file: ${filePath}`, 1)
  } catch {
    fail(ctx, `script file missing: ${filePath}`, 1)
  }
  const interpreter = interpreterFor(filePath)
  if (interpreter === undefined) {
    fail(ctx, `no interpreter known for ${filePath}`, 1)
  }
  const argv = runArgv(interpreter, filePath, extra)
  const code = await new Promise<number | null>(resolvePromise => {
    const child = spawn(interpreter, argv, { stdio: 'inherit', windowsHide: true })
    child.on('error', error => {
      process.stderr.write(`rin: failed to start ${interpreter}: ${error.message}\n`)
      resolvePromise(1)
    })
    child.on('close', resolvePromise)
  })
  process.exitCode = code ?? 1
}

/** Unregister a script (the file itself is untouched). */
async function cmdScriptRemove(ctx: CommandContext, args: readonly string[]): Promise<void> {
  const name = args[0]
  if (name === undefined) fail(ctx, 'script rm requires a script name')
  const id = `${PREFIX}${name}`
  await ctx.service.remove(ctx.scope, ctx.workspaceOf(), id)
  ctx.out(() => `unregistered ${id}`, { removed: id })
}

/** Check every registration's file still exists; report status per script. */
async function cmdScriptRefresh(ctx: CommandContext): Promise<void> {
  const ids = await ctx.service.list(ctx.scope, ctx.workspaceOf(), PREFIX)
  const results: Array<{ id: string; status: 'ok' | 'missing' | 'no-path' }> = []
  for (const id of ids) {
    const found = await ctx.service.read(ctx.scope, ctx.workspaceOf(), id)
    if (found === undefined) continue
    const filePath = scriptPathOf(found.node.content)
    if (filePath === undefined) {
      results.push({ id, status: 'no-path' })
      continue
    }
    try {
      const info = await stat(filePath)
      results.push({ id, status: info.isFile() ? 'ok' : 'missing' })
    } catch {
      results.push({ id, status: 'missing' })
    }
  }
  if (results.length === 0) {
    if (ctx.json) process.stdout.write('[]\n')
    return
  }
  ctx.out(
    () => results.map(entry => `${entry.id}: ${entry.status}`).join('\n'),
    results,
  )
}

/** Extract the recorded `路径: ` line from a registration body. */
function scriptPathOf(content: string): string | undefined {
  const line = content.split('\n').find(line => line.startsWith('路径: '))
  return line?.slice('路径: '.length)
}

/** The interpreter executable for a script path, by extension. */
function interpreterFor(filePath: string): string | undefined {
  const dot = filePath.lastIndexOf('.')
  const ext = dot < 0 ? '' : filePath.slice(dot).toLowerCase()
  switch (ext) {
    case '.ts':
    case '.js':
    case '.mjs':
    case '.cjs':
      return 'node'
    case '.py':
      return 'python'
    case '.ps1':
      return 'powershell'
    case '.sh':
      return 'bash'
    case '.bat':
    case '.cmd':
      return 'cmd'
    default:
      return undefined
  }
}

/** Interpreter argv for a script file plus extra arguments. */
function runArgv(interpreter: string, filePath: string, extra: readonly string[]): string[] {
  switch (interpreter) {
    case 'cmd':
      return ['/c', filePath, ...extra]
    case 'powershell':
      return ['-NoProfile', '-File', filePath, ...extra]
    default:
      return [filePath, ...extra]
  }
}
