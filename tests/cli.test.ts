// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * End-to-end smoke tests for the `rin` CLI: spawn real `node src/cli.ts`
 * processes in temp directories and assert on stdout/stderr/exit codes.
 * A temp `--central` root keeps the real `~/.dsh/memory` untouched.
 */

import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url))

interface CliResult {
  code: number | null
  stdout: string
  stderr: string
}

interface CliEnv {
  cwd: string
  central: string
}

function runCli(args: readonly string[], env: CliEnv, input?: string): CliResult {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd: env.cwd,
    input,
    encoding: 'utf8',
    env: { ...process.env },
    windowsHide: true,
  })
  return { code: result.status, stdout: result.stdout, stderr: result.stderr }
}

/** Run the CLI in a child process and await its completion. */
function runCliAsync(args: readonly string[], env: CliEnv): Promise<CliResult> {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd: env.cwd,
      env: { ...process.env },
      windowsHide: true,
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString() })
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
    child.on('close', code => resolve({ code, stdout, stderr }))
  })
}

/** Parse stdout as JSON (for --json runs). */
function asJson(result: CliResult): unknown {
  assert.equal(result.code, 0, `expected exit 0, got ${result.code}: ${result.stderr}`)
  return JSON.parse(result.stdout)
}

async function makeEnv(): Promise<CliEnv & { cleanup: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), 'rin-cli-'))
  const cwd = join(root, 'ws')
  const central = join(root, 'central')
  await mkdir(cwd, { recursive: true })
  return { cwd, central, cleanup: () => rm(root, { recursive: true, force: true }) }
}

test('help and version exit 0', async () => {
  const env = await makeEnv()
  try {
    const help = runCli(['help'], env)
    assert.equal(help.code, 0)
    assert.match(help.stdout, /Usage:/)
    assert.match(help.stdout, /remember <id>/)
    const noArgs = runCli([], env)
    assert.equal(noArgs.code, 0)
    assert.match(noArgs.stdout, /Usage:/)
    const version = runCli(['--version'], env)
    assert.equal(version.code, 0)
    assert.match(version.stdout.trim(), /^\d+\.\d+\.\d+$/)
    const guide = runCli(['guide'], env)
    assert.equal(guide.code, 0)
    assert.match(guide.stdout, /Rin — Agent 记忆系统接入指南/)
    assert.match(guide.stdout, /remember <id>/)
    assert.match(guide.stdout, /handoff\//)
  } finally {
    await env.cleanup()
  }
})

test('unknown command and unknown option exit 2', async () => {
  const env = await makeEnv()
  try {
    const bad = runCli(['frobnicate'], env)
    assert.equal(bad.code, 2)
    assert.match(bad.stderr, /unknown command/)
    const badOpt = runCli(['list', '--nope'], env)
    assert.equal(badOpt.code, 2)
    assert.match(badOpt.stderr, /unknown option/)
    const missing = runCli(['remember'], env)
    assert.equal(missing.code, 2)
    assert.match(missing.stderr, /remember requires a node id/)
  } finally {
    await env.cleanup()
  }
})

test('remember/read roundtrip with Chinese content (--json)', async () => {
  const env = await makeEnv()
  try {
    const saved = runCli(['remember', 'bugfix/alpha', '-t', '修复 Alpha', '-m', '第一版', '--content', '修复了崩溃（ ´ ▽ ` ）'], env)
    assert.equal(saved.code, 0, saved.stderr)
    assert.match(saved.stdout, /saved bugfix\/alpha/)

    const read = runCli(['read', 'bugfix/alpha', '--json'], env)
    const parsed = asJson(read) as { node: { id: string; title: string; content: string; scope: string }; timeline: Array<{ action: string; message: string }> }
    assert.equal(parsed.node.id, 'bugfix/alpha')
    assert.equal(parsed.node.title, '修复 Alpha')
    assert.equal(parsed.node.content, '修复了崩溃（ ´ ▽ ` ）')
    assert.equal(parsed.node.scope, 'workspace')
    assert.equal(parsed.timeline.length, 1)
    assert.equal(parsed.timeline[0]!.action, 'created')
  } finally {
    await env.cleanup()
  }
})

test('remember reads content from stdin', async () => {
  const env = await makeEnv()
  try {
    const saved = runCli(['remember', 'from-stdin', '-t', 'Stdin'], env, 'content via stdin')
    assert.equal(saved.code, 0, saved.stderr)
    const read = runCli(['read', 'from-stdin', '--json'], env)
    const parsed = asJson(read) as { node: { content: string } }
    assert.equal(parsed.node.content, 'content via stdin')
  } finally {
    await env.cleanup()
  }
})

test('read of a missing id fails with exit 1 and a stderr message', async () => {
  const env = await makeEnv()
  try {
    const result = runCli(['read', 'ghost'], env)
    assert.equal(result.code, 1)
    assert.match(result.stderr, /no memory "ghost"/)
    const jsonResult = runCli(['read', 'ghost', '--json'], env)
    assert.equal(jsonResult.code, 1)
    assert.deepEqual(JSON.parse(jsonResult.stderr), { error: 'no memory "ghost"' })
  } finally {
    await env.cleanup()
  }
})

test('list starts empty and reports ids after writes, with prefix filter', async () => {
  const env = await makeEnv()
  try {
    assert.equal(runCli(['list'], env).stdout, '')
    runCli(['remember', 'a', '--content', 'x'], env)
    runCli(['remember', 'dir/b', '--content', 'y'], env)
    assert.equal(runCli(['list'], env).stdout, 'a\ndir/b\n')
    assert.equal(runCli(['list', '--prefix', 'dir/'], env).stdout, 'dir/b\n')
    assert.deepEqual(asJson(runCli(['list', '--json'], env)), ['a', 'dir/b'])
  } finally {
    await env.cleanup()
  }
})

test('search without --scope walks the cwd chain, JSON keeps store grouping', async () => {
  const env = await makeEnv()
  try {
    runCli(['remember', 'note', '-t', 'Note', '--content', 'needle in workspace'], env)
    const hits = asJson(runCli(['search', 'needle', '--json'], env)) as Array<{ store: string; hits: Array<{ id: string; matchCount: number }> }>
    assert.equal(hits.length, 1)
    assert.equal(hits[0]!.store, join(env.cwd, '.rin'))
    assert.equal(hits[0]!.hits[0]!.id, 'note')
    // human output contains the store path and the hit
    const human = runCli(['search', 'needle'], env)
    assert.match(human.stdout, /needle in workspace/)
    // explicit --scope workspace searches only that store
    const scoped = asJson(runCli(['search', 'needle', '--scope', 'workspace', '--json'], env)) as Array<{ id: string }>
    assert.equal(scoped.length, 1)
    assert.equal(scoped[0]!.id, 'note')
  } finally {
    await env.cleanup()
  }
})

test('central store works with --scope central and a custom --central root', async () => {
  const env = await makeEnv()
  try {
    const saved = runCli(['remember', 'tool/git', '-t', 'Git', '--content', '/usr/bin/git', '--scope', 'central', '--central', env.central], env)
    assert.equal(saved.code, 0, saved.stderr)
    const read = runCli(['read', 'tool/git', '--scope', 'central', '--central', env.central, '--json'], env)
    const parsed = asJson(read) as { node: { content: string } }
    assert.equal(parsed.node.content, '/usr/bin/git')
  } finally {
    await env.cleanup()
  }
})

test('timeline shows created then updated, newest first', async () => {
  const env = await makeEnv()
  try {
    runCli(['remember', 't', '-t', 'T', '-m', 'first', '--content', 'v1'], env)
    runCli(['remember', 't', '-t', 'T', '-m', 'second', '--content', 'v2'], env)
    const parsed = asJson(runCli(['timeline', 't', '--json'], env)) as Array<{ action: string; message: string }>
    assert.deepEqual(parsed.map(entry => entry.message), ['second', 'first'])
    assert.equal(parsed[0]!.action, 'updated')
    assert.equal(parsed[1]!.action, 'created')
  } finally {
    await env.cleanup()
  }
})

test('branch lifecycle: create, list, current, checkout, merge', async () => {
  const env = await makeEnv()
  try {
    runCli(['remember', 'base', '--content', 'base'], env)
    const main = runCli(['branch', '--current'], env).stdout.trim()
    assert.notEqual(main, '')

    assert.equal(runCli(['branch', 'feature'], env).code, 0)
    assert.equal(runCli(['branch', '--current'], env).stdout.trim(), 'feature')
    assert.equal(runCli(['branches'], env).stdout, `${[main, 'feature'].sort().join('\n')}\n`)
    runCli(['remember', 'added', '--content', 'new work'], env)

    assert.equal(runCli(['checkout', main], env).code, 0)
    const merged = asJson(runCli(['merge', 'feature', '--json'], env)) as { merged: string[]; conflicts: unknown[] }
    assert.deepEqual(merged.conflicts, [])
    assert.deepEqual(merged.merged, ['added'])
    assert.equal(runCli(['read', 'added', '--json'], env).code, 0)

    // invalid branch name is rejected before touching git
    const bad = runCli(['branch', 'UPPER'], env)
    assert.equal(bad.code, 1)
    assert.match(bad.stderr, /branch name/)
  } finally {
    await env.cleanup()
  }
})

test('usage errors exit cleanly without leaking a crash stack', async () => {
  const env = await makeEnv()
  try {
    // regression: branch name validation used to throw ExitSignal past main()
    const bad = runCli(['branch', 'UPPER'], env)
    assert.equal(bad.code, 1)
    assert.match(bad.stderr, /branch name/)
    assert.doesNotMatch(bad.stderr, /ExitSignal|triggerUncaughtException/)
    const missing = runCli(['remember'], env)
    assert.equal(missing.code, 2)
    assert.doesNotMatch(missing.stderr, /ExitSignal|triggerUncaughtException/)
    const badJson = runCli(['read', 'ghost', '--json'], env)
    assert.equal(badJson.code, 1)
    assert.doesNotMatch(badJson.stderr, /ExitSignal|triggerUncaughtException/)
    assert.deepEqual(JSON.parse(badJson.stderr), { error: 'no memory "ghost"' })
  } finally {
    await env.cleanup()
  }
})

test('concurrent cross-process writes are serialized and never interleave', async () => {
  const env = await makeEnv()
  try {
    const [a, b] = await Promise.all([
      runCliAsync(['remember', 'conc/a', '-t', 'A', '--content', 'A content', '-m', 'write A'], env),
      runCliAsync(['remember', 'conc/b', '-t', 'B', '--content', 'B content', '-m', 'write B'], env),
    ])
    assert.equal(a.code, 0, a.stderr)
    assert.equal(b.code, 0, b.stderr)
    // both nodes present, each with its own single commit
    const ids = asJson(runCli(['list', '--json'], env)) as string[]
    assert.deepEqual(ids.sort(), ['conc/a', 'conc/b'])
    const timelineA = asJson(runCli(['timeline', 'conc/a', '--json'], env)) as Array<{ action: string; message: string }>
    assert.equal(timelineA.length, 1)
    assert.equal(timelineA[0]!.action, 'created')
    assert.equal(timelineA[0]!.message, 'write A')
    const timelineB = asJson(runCli(['timeline', 'conc/b', '--json'], env)) as Array<{ action: string; message: string }>
    assert.equal(timelineB.length, 1)
    assert.equal(timelineB[0]!.message, 'write B')
    // the lock is released afterwards: the next write proceeds normally
    const third = runCli(['remember', 'conc/c', '--content', 'C', '-m', 'write C'], env)
    assert.equal(third.code, 0, third.stderr)
  } finally {
    await env.cleanup()
  }
})

test('archive hides from list, unarchive restores', async () => {
  const env = await makeEnv()
  try {
    runCli(['remember', 'old', '--content', 'stale'], env)
    assert.equal(runCli(['archive', 'old'], env).stdout.trim(), 'archived old → archive/old')
    assert.equal(runCli(['list'], env).stdout, '')
    assert.equal(runCli(['list', '--prefix', 'archive/'], env).stdout, 'archive/old\n')
    assert.equal(runCli(['unarchive', 'old'], env).stdout.trim(), 'restored old')
    assert.equal(runCli(['list'], env).stdout, 'old\n')
  } finally {
    await env.cleanup()
  }
})

test('remove deletes a node', async () => {
  const env = await makeEnv()
  try {
    runCli(['remember', 'gone', '--content', 'x'], env)
    assert.equal(runCli(['remove', 'gone'], env).stdout.trim(), 'removed gone')
    assert.equal(runCli(['list'], env).stdout, '')
    const again = runCli(['remove', 'gone'], env)
    assert.equal(again.code, 1)
    assert.match(again.stderr, /no memory "gone" to remove/)
  } finally {
    await env.cleanup()
  }
})

test('log lists commits, diff shows the last change', async () => {
  const env = await makeEnv()
  try {
    runCli(['remember', 'd', '-t', 'D', '-m', 'create d', '--content', 'v1'], env)
    const log1 = runCli(['log'], env)
    assert.equal(log1.code, 0)
    assert.match(log1.stdout, /create d/)
    // single version: nothing to diff
    const noDiff = runCli(['diff', 'd'], env)
    assert.equal(noDiff.code, 0)
    assert.match(noDiff.stdout, /nothing to diff/)
    runCli(['remember', 'd', '-t', 'D', '-m', 'update d', '--content', 'v2'], env)
    const diff = asJson(runCli(['diff', 'd', '--json'], env)) as { id: string; diff: string }
    assert.equal(diff.id, 'd')
    assert.match(diff.diff, /-v1/)
    assert.match(diff.diff, /\+v2/)
    const jsonLog = asJson(runCli(['log', '--json'], env)) as Array<{ message: string }>
    assert.equal(jsonLog.length, 2)
    assert.equal(jsonLog[0]!.message, 'update d')
  } finally {
    await env.cleanup()
  }
})

test('init and scope report the store chain', async () => {
  const env = await makeEnv()
  try {
    const init = runCli(['init'], env)
    assert.equal(init.code, 0)
    assert.match(init.stdout, /initialized .*\.rin/)
    runCli(['remember', 'x', '--content', 'x'], env)
    const scope = runCli(['scope'], env)
    assert.equal(scope.code, 0)
    assert.ok(scope.stdout.includes(join(env.cwd, '.rin')), scope.stdout)
    const jsonScope = asJson(runCli(['scope', '--json', '--central', env.central], env)) as Array<{ store: string; kind: string }>
    assert.ok(jsonScope.some(entry => entry.kind === 'workspace'))
    assert.ok(jsonScope.some(entry => entry.kind === 'central' && entry.store === env.central))
  } finally {
    await env.cleanup()
  }
})

test('merge conflict reports both sides, then --ours reconciles', async () => {
  const env = await makeEnv()
  try {
    runCli(['remember', 'same', '--content', 'base'], env)
    const main = runCli(['branch', '--current'], env).stdout.trim()
    runCli(['branch', 'other'], env)
    runCli(['remember', 'same', '--content', 'other side'], env)
    runCli(['checkout', main], env)
    runCli(['remember', 'same', '--content', 'main side'], env)
    const conflicted = asJson(runCli(['merge', 'other', '--json'], env)) as {
      merged: string[]
      conflicts: Array<{ id: string; toContent: string; fromContent: string }>
    }
    assert.deepEqual(conflicted.merged, [])
    assert.equal(conflicted.conflicts.length, 1)
    assert.match(conflicted.conflicts[0]!.toContent, /main side/)
    assert.match(conflicted.conflicts[0]!.fromContent, /other side/)
    // reconcile, then resolve with --ours
    runCli(['remember', 'same', '--content', 'combined'], env)
    const resolved = asJson(runCli(['merge', 'other', '--ours', '--json'], env)) as { merged: string[]; conflicts: unknown[] }
    assert.deepEqual(resolved.conflicts, [])
    const read = asJson(runCli(['read', 'same', '--json'], env)) as { node: { content: string } }
    assert.equal(read.node.content, 'combined')
  } finally {
    await env.cleanup()
  }
})

/** Count commits of the script repository (0 before its first add). */
function scriptCommitCount(env: CliEnv): number {
  const result = runCli(['git', '-C', '.rin-scripts', 'rev-list', '--count', 'HEAD'], env)
  return result.code === 0 ? Number(result.stdout.trim()) : 0
}

test('script add copies into an independent git repo; missing 目的 exits 2 with template', async () => {
  const env = await makeEnv()
  try {
    await mkdir(join(env.cwd, '.tmp'), { recursive: true })
    const source = [
      '#!/usr/bin/env node',
      '// 目的: 打印问候语',
      '// 用法: greet <名字>',
      '// 期望: stdout 含问候词',
      'console.log("hi " + process.argv[2])',
    ].join('\n')
    await writeFile(join(env.cwd, '.tmp', 'greet.mjs'), source, 'utf8')

    const added = runCli(['script', 'add', '.tmp/greet.mjs'], env)
    assert.equal(added.code, 0, added.stderr)
    assert.match(added.stdout, /registered greet \(\.rin-scripts\/greet\.mjs\)/)
    // a .tmp source earns the temporary-zone hint
    assert.match(added.stdout, /源件仍在临时区/)
    // the library is its own git repository with its own commit
    assert.ok((await stat(join(env.cwd, '.rin-scripts', '.git'))).isDirectory())
    const history = runCli(['git', '-C', '.rin-scripts', 'log', '--format=%s'], env)
    assert.match(history.stdout, /^script: add greet/m)

    // re-adding the same id produces an update commit
    await writeFile(join(env.cwd, '.tmp', 'greet.mjs'), `${source}\n// touched\n`, 'utf8')
    const updated = runCli(['script', 'add', '.tmp/greet.mjs'], env)
    assert.equal(updated.code, 0, updated.stderr)
    assert.match(updated.stdout, /updated greet/)
    const history2 = runCli(['git', '-C', '.rin-scripts', 'log', '--format=%s'], env)
    assert.match(history2.stdout, /^script: update greet/m)

    // a script without 目的 is refused with the header template
    await writeFile(join(env.cwd, 'naked.mjs'), 'console.log("no header")\n', 'utf8')
    const naked = runCli(['script', 'add', 'naked.mjs'], env)
    assert.equal(naked.code, 2)
    assert.match(naked.stderr, /缺少「目的」字段/)
    assert.match(naked.stderr, /# 用法: 调用方式与参数说明/)
    assert.match(runCli(['scripts'], env).stdout, /greet  打印问候语（从未验证）/)
    assert.doesNotMatch(runCli(['scripts'], env).stdout, /naked/)
  } finally {
    await env.cleanup()
  }
})

test('script add stores the LF-normalized form; EOL-only churn is not dirt', async () => {
  const env = await makeEnv()
  try {
    const crlf = ['// 目的: CRLF 源', 'console.log(1)'].join('\r\n') + '\r\n'
    await writeFile(join(env.cwd, 'crlf.mjs'), crlf, 'utf8')
    const added = runCli(['script', 'add', 'crlf.mjs'], env)
    assert.equal(added.code, 0, added.stderr)
    // the library copy is LF-canonical
    const libRaw = await readFile(join(env.cwd, '.rin-scripts', 'crlf.mjs'), 'utf8')
    assert.doesNotMatch(libRaw, /\r/)
    // rewriting the identical content with CRLF endings is autocrlf-clean noise, not dirt
    await writeFile(join(env.cwd, '.rin-scripts', 'crlf.mjs'), crlf, 'utf8')
    const showJson = asJson(runCli(['script', 'show', 'crlf', '--json'], env)) as { dirty: boolean }
    assert.equal(showJson.dirty, false)
  } finally {
    await env.cleanup()
  }
})

test('script list and show build the catalog from headers across comment styles', async () => {
  const env = await makeEnv()
  try {
    await mkdir(join(env.cwd, 'tools'), { recursive: true })
    await writeFile(join(env.cwd, 'tools', 'greet.mjs'), [
      '#!/usr/bin/env node',
      '// 目的: 打印问候语',
      '// 用法: greet <名字>',
      '// 期望: stdout 含问候词',
      'console.log("hi")',
    ].join('\n'), 'utf8')
    await writeFile(join(env.cwd, 'tools', 'boom.mjs'), [
      '// 目的：故意非零退出（全角冒号头）',
      '// 用法: boom',
      'process.exit(7)',
    ].join('\n'), 'utf8')
    runCli(['script', 'add', 'tools/greet.mjs'], env)
    runCli(['script', 'add', 'tools/boom.mjs'], env)

    const list = runCli(['scripts'], env)
    assert.equal(list.code, 0, list.stderr)
    assert.match(list.stdout, /greet  打印问候语（从未验证）/)
    assert.match(list.stdout, /boom  故意非零退出（全角冒号头）（从未验证）/)

    const rows = asJson(runCli(['script', 'list', '--json'], env)) as Array<{ id: string; purpose: string; lastVerify: string | null }>
    assert.deepEqual(rows.map(row => row.id), ['boom', 'greet'])
    assert.equal(rows[1]!.purpose, '打印问候语')
    assert.equal(rows[1]!.lastVerify, null)

    const show = runCli(['script', 'show', 'greet'], env)
    assert.equal(show.code, 0, show.stderr)
    assert.match(show.stdout, /目的: 打印问候语/)
    assert.match(show.stdout, /用法: greet <名字>/)
    assert.match(show.stdout, /期望: stdout 含问候词/)
    assert.doesNotMatch(show.stdout, /覆盖:/)
    assert.match(show.stdout, /状态: 干净/)

    const showJson = asJson(runCli(['script', 'show', 'boom', '--json'], env)) as {
      id: string
      header: { purpose?: string }
      verifies: unknown[]
      dirty: boolean
    }
    assert.equal(showJson.id, 'boom')
    assert.equal(showJson.header.purpose, '故意非零退出（全角冒号头）')
    assert.deepEqual(showJson.verifies, [])
    assert.equal(showJson.dirty, false)
  } finally {
    await env.cleanup()
  }
})

test('script run executes the library copy with exit passthrough and zero commits', async () => {
  const env = await makeEnv()
  try {
    await mkdir(join(env.cwd, 'tools'), { recursive: true })
    await writeFile(join(env.cwd, 'tools', 'greet.mjs'), [
      '// 目的: 打印问候语',
      'console.log("hi " + process.argv[2])',
    ].join('\n'), 'utf8')
    await writeFile(join(env.cwd, 'tools', 'boom.mjs'), ['// 目的: 故意失败', 'process.exit(7)'].join('\n'), 'utf8')
    runCli(['script', 'add', 'tools/greet.mjs'], env)
    runCli(['script', 'add', 'tools/boom.mjs'], env)

    // delete the sources: run must work from the library copy alone
    await rm(join(env.cwd, 'tools', 'greet.mjs'))
    await rm(join(env.cwd, 'tools', 'boom.mjs'))

    const commitsBefore = scriptCommitCount(env)
    const run = runCli(['script', 'run', 'greet', '--', '凛'], env)
    assert.equal(run.code, 0, run.stderr)
    assert.equal(run.stdout, 'hi 凛\n')
    const boom = runCli(['script', 'run', 'boom'], env)
    assert.equal(boom.code, 7)
    // runs never touch the repository history (or anything else)
    assert.equal(scriptCommitCount(env), commitsBefore)
  } finally {
    await env.cleanup()
  }
})

test('script verify records success AND failure into the committed audit log; show shows them', async () => {
  const env = await makeEnv()
  try {
    await writeFile(join(env.cwd, 'ok.mjs'), ['// 目的: 应当通过', 'process.exit(0)'].join('\n'), 'utf8')
    await writeFile(join(env.cwd, 'bad.mjs'), ['// 目的: 应当失败', 'process.exit(3)'].join('\n'), 'utf8')
    runCli(['script', 'add', 'ok.mjs'], env)
    runCli(['script', 'add', 'bad.mjs'], env)
    const commitsBefore = scriptCommitCount(env)

    const good = runCli(['script', 'verify', 'ok'], env)
    assert.equal(good.code, 0, good.stderr)
    assert.match(good.stdout, /verified ok: exit 0/)
    // nonzero exits are recorded too — that is exactly what verify is for
    const ugly = runCli(['script', 'verify', 'bad'], env)
    assert.equal(ugly.code, 3)
    assert.match(ugly.stdout, /verified bad: exit 3/)

    // two verify runs, two audit commits
    assert.equal(scriptCommitCount(env), commitsBefore + 2)
    const logRaw = await readFile(join(env.cwd, '.rin-scripts', '.verify', 'bad.jsonl'), 'utf8')
    const record = JSON.parse(logRaw.trim()) as { time: string; exitCode: number; head: string }
    assert.equal(record.exitCode, 3)
    assert.ok(!Number.isNaN(Date.parse(record.time)))
    assert.match(record.head, /^[0-9a-f]{40}$/)

    const show = runCli(['script', 'show', 'bad'], env)
    assert.match(show.stdout, /最近验证:\n  \d{4}-\d{2}-\d{2} \d{2}:\d{2}  exit 3  @ [0-9a-f]{12}/)
    const showJson = asJson(runCli(['script', 'show', 'ok', '--json'], env)) as { verifies: Array<{ exitCode: number }> }
    assert.deepEqual(showJson.verifies.map(entry => entry.exitCode), [0])
  } finally {
    await env.cleanup()
  }
})

test('script rm deletes the library copy and log but not the source; refresh reports health', async () => {
  const env = await makeEnv()
  try {
    await writeFile(join(env.cwd, 'keepme.mjs'), ['// 目的: 原件不受影响', 'console.log(1)'].join('\n'), 'utf8')
    runCli(['script', 'add', 'keepme.mjs'], env)

    const removed = runCli(['script', 'rm', 'keepme'], env)
    assert.equal(removed.code, 0, removed.stderr)
    assert.match(removed.stdout, /removed keepme/)
    assert.equal(runCli(['scripts'], env).stdout, '')
    await assert.rejects(stat(join(env.cwd, '.rin-scripts', 'keepme.mjs')))
    // the ORIGINAL source file is independent and untouched
    assert.ok((await stat(join(env.cwd, 'keepme.mjs'))).isFile())

    // refresh on an empty library says so
    const emptyRefresh = runCli(['script', 'refresh'], env)
    assert.match(emptyRefresh.stdout, /为空/)

    // manual dirt and a header-less stray are flagged
    await writeFile(join(env.cwd, '.rin-scripts', 'dirty.mjs'), ['// 目的: 将被手改', 'console.log(1)'].join('\n'), 'utf8')
    runCli(['script', 'add', 'dirty.mjs'], env)
    await writeFile(join(env.cwd, '.rin-scripts', 'dirty.mjs'), ['// 目的: 手改未提交', 'console.log(2)'].join('\n'), 'utf8')
    await writeFile(join(env.cwd, '.rin-scripts', 'stray.py'), 'print(1)\n', 'utf8')
    const problems = asJson(runCli(['script', 'refresh', '--json'], env)) as { total: number; problems: Array<{ id: string; issue: string }> }
    assert.equal(problems.total, 2)
    assert.ok(problems.problems.some(problem => problem.id === 'dirty' && /未提交改动/.test(problem.issue)))
    assert.ok(problems.problems.some(problem => problem.id === 'stray' && /目的/.test(problem.issue)))

    // re-adding commits the dirt away; removing the stray heals the library
    runCli(['script', 'add', '.rin-scripts/dirty.mjs'], env)
    runCli(['script', 'rm', 'stray'], env)
    const healed = runCli(['script', 'refresh'], env)
    assert.match(healed.stdout, /脚本库健康：1 个脚本/)
  } finally {
    await env.cleanup()
  }
})

test('the code repository stays clean of script operations; .gitignore gains .rin-scripts/', async () => {
  const env = await makeEnv()
  try {
    assert.equal(runCli(['init'], env).code, 0)
    await writeFile(join(env.cwd, 'v.mjs'), ['// 目的: 干净共居', 'console.log(1)'].join('\n'), 'utf8')
    assert.equal(runCli(['script', 'add', 'v.mjs'], env).code, 0)
    const firstVerify = runCli(['script', 'verify', 'v'], env)
    assert.equal(firstVerify.code, 0, firstVerify.stderr)
    assert.match(firstVerify.stdout, /verified v: exit 0/)

    // the ignore file covers both the memory store and the script library
    const ignore = await readFile(join(env.cwd, '.gitignore'), 'utf8')
    assert.match(ignore, /\.rin\//)
    assert.match(ignore, /\.rin-scripts\//)
    // the script library is NOT tracked by the code repository

    // commit the current state, then confirm later operations add no dirt
    assert.equal(runCli(['git', 'add', '-A'], env).code, 0)
    assert.equal(runCli(['git', '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'base'], env).code, 0)
    assert.equal(runCli(['script', 'run', 'v'], env).code, 0)
    assert.equal(runCli(['script', 'verify', 'v'], env).code, 0)
    assert.equal(runCli(['git', 'status', '--porcelain'], env).stdout, '')
    const tracked = runCli(['git', 'ls-files'], env).stdout
    assert.doesNotMatch(tracked, /\.rin-scripts\//)
    assert.match(tracked, /v\.mjs/)
  } finally {
    await env.cleanup()
  }
})

test('script usage errors exit 2', async () => {
  const env = await makeEnv()
  try {
    assert.equal(runCli(['script', 'add'], env).code, 2)
    assert.equal(runCli(['script', 'add', 'nope.mjs'], env).code, 2)
    assert.equal(runCli(['script', 'bogus'], env).code, 2)
    assert.equal(runCli(['script', 'run', 'ghost'], env).code, 2)
    assert.equal(runCli(['script', 'show', 'ghost'], env).code, 2)
    assert.equal(runCli(['script', 'rm', 'ghost'], env).code, 2)

    // unsupported extension
    await writeFile(join(env.cwd, 'data.txt'), 'plain\n', 'utf8')
    const txt = runCli(['script', 'add', 'data.txt'], env)
    assert.equal(txt.code, 2)
    assert.match(txt.stderr, /unsupported script extension/)

    // flat ids only: a slash-bearing --id is rejected
    await writeFile(join(env.cwd, 'nested.mjs'), '# 目的: x\nconsole.log(1)', 'utf8')
    const slashed = runCli(['script', 'add', 'nested.mjs', '--id', 'a/b'], env)
    assert.equal(slashed.code, 2)
    assert.match(slashed.stderr, /invalid script id/)
  } finally {
    await env.cleanup()
  }
})

test('rin git passes args through to the available git', async () => {
  const env = await makeEnv()
  try {
    const version = runCli(['git', '--version'], env)
    assert.equal(version.code, 0, version.stderr)
    assert.match(version.stdout, /^git version /)

    assert.equal(runCli(['git', 'init'], env).code, 0)
    await writeFile(join(env.cwd, 'code.txt'), 'hello\n', 'utf8')
    assert.equal(runCli(['git', 'add', 'code.txt'], env).code, 0)
    const commit = runCli(['git', '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'first'], env)
    assert.equal(commit.code, 0, commit.stderr)
    // the memory nudge fires after a successful commit
    assert.match(commit.stderr, /沉淀记忆/)
    const log = runCli(['git', 'log', '--oneline'], env)
    assert.equal(log.code, 0)
    assert.match(log.stdout, /first/)
  } finally {
    await env.cleanup()
  }
})

test('remember turns literal \\n in content into real newlines', async () => {
  const env = await makeEnv()
  try {
    const saved = runCli(['remember', 'handoff/demo', '-t', 'Demo', '--content', '目标: a\\n进度: b\\n下一步: c'], env)
    assert.equal(saved.code, 0, saved.stderr)
    const read = asJson(runCli(['read', 'handoff/demo', '--json'], env)) as { node: { content: string } }
    assert.equal(read.node.content, '目标: a\n进度: b\n下一步: c')
  } finally {
    await env.cleanup()
  }
})

test('rin revert restores a memory to a previous revision', async () => {
  const env = await makeEnv()
  try {
    runCli(['remember', 'doc', '-t', 'Doc', '--content', 'v1'], env)
    runCli(['remember', 'doc', '-t', 'Doc', '--content', 'v2'], env)
    runCli(['remember', 'doc', '-t', 'Doc', '--content', 'v3'], env)
    const timeline = asJson(runCli(['timeline', 'doc', '--json'], env)) as Array<{ revision: string }>
    const v1Rev = timeline[2]!.revision

    const reverted = runCli(['revert', 'doc', '--to', v1Rev], env)
    assert.equal(reverted.code, 0, reverted.stderr)
    const read = asJson(runCli(['read', 'doc', '--json'], env)) as { node: { content: string } }
    assert.equal(read.node.content, 'v1')
    // the revert itself lands on the timeline
    const after = asJson(runCli(['timeline', 'doc', '--json'], env)) as Array<{ message: string }>
    assert.match(after[0]!.message, /revert doc/)

    // usage errors
    assert.equal(runCli(['revert', 'doc'], env).code, 2)
    const badRev = runCli(['revert', 'doc', '--to', 'deadbeef'], env)
    assert.equal(badRev.code, 1)
    assert.match(badRev.stderr, /does not contain/)
  } finally {
    await env.cleanup()
  }
})

test('rin status shows the project memory overview and handoffs', async () => {
  const env = await makeEnv()
  try {
    runCli(['remember', 'alpha', '-t', 'A', '--content', 'x'], env)
    runCli(['remember', 'handoff/next', '-t', 'Next', '--content', '交接'], env)
    const status = runCli(['status'], env)
    assert.equal(status.code, 0, status.stderr)
    assert.match(status.stdout, /记忆: 2 条/)
    assert.match(status.stdout, /handoff\/next/)
    assert.match(status.stdout, /建议/)
    const json = asJson(runCli(['status', '--json'], env)) as { memoryCount: number; handoffs: string[] }
    assert.equal(json.memoryCount, 2)
    assert.deepEqual(json.handoffs, ['handoff/next'])
  } finally {
    await env.cleanup()
  }
})

test('rin status reports the script library and loose .tmp scripts, silent when empty', async () => {
  const env = await makeEnv()
  try {
    // empty project: both sections stay silent
    const quiet = runCli(['status'], env)
    assert.doesNotMatch(quiet.stdout, /脚本:|临时区:/)
    const quietJson = asJson(runCli(['status', '--json'], env)) as { scripts: { total: number }; tempScripts: string[] }
    assert.equal(quietJson.scripts.total, 0)
    assert.deepEqual(quietJson.tempScripts, [])

    // register one healthy script, leave a loose twin + an unregistered stray
    await mkdir(join(env.cwd, '.tmp'), { recursive: true })
    await writeFile(join(env.cwd, '.tmp', 'kept.mjs'), ['// 目的: 已登记的脚本', 'console.log(1)'].join('\n'), 'utf8')
    runCli(['script', 'add', '.tmp/kept.mjs'], env)
    // a registered .tmp file no longer counts as loose
    await writeFile(join(env.cwd, '.tmp', 'loose.py'), '# 目的: 未登记\nprint(1)\n', 'utf8')
    await writeFile(join(env.cwd, '.tmp', 'notes.txt'), 'not a script\n', 'utf8')
    // nested layout (.tmp/scripts/) is scanned too
    await mkdir(join(env.cwd, '.tmp', 'scripts'), { recursive: true })
    await writeFile(join(env.cwd, '.tmp', 'scripts', 'nested.js'), '// 目的: 未登记的嵌套散件\nconsole.log(1)\n', 'utf8')

    const status = runCli(['status'], env)
    assert.match(status.stdout, /脚本: 登记 1 个（1 个从未 verify）/)
    assert.match(status.stdout, /临时区: 2 个未登记脚本/)
    assert.match(status.stdout, /\.tmp\/loose\.py/)
    assert.match(status.stdout, /\.tmp\/scripts\/nested\.js/)
    assert.doesNotMatch(status.stdout, /\.tmp\/kept\.mjs/)
    assert.doesNotMatch(status.stdout, /notes\.txt/)

    // verify heals the never-verified count; dirt shows up too
    runCli(['script', 'verify', 'kept'], env)
    await writeFile(join(env.cwd, '.rin-scripts', 'kept.mjs'), ['// 目的: 已登记但被手改', 'console.log(2)'].join('\n'), 'utf8')
    const dirtyStatus = runCli(['status'], env)
    assert.match(dirtyStatus.stdout, /脚本: 登记 1 个（1 个库内脏改）/)
    const json = asJson(runCli(['status', '--json'], env)) as { scripts: { total: number; dirty: number; neverVerified: number } }
    assert.equal(json.scripts.total, 1)
    assert.equal(json.scripts.dirty, 1)
    assert.equal(json.scripts.neverVerified, 0)
  } finally {
    await env.cleanup()
  }
})

test('rin git isolates memory from the code repository (privacy guard)', async () => {
  const env = await makeEnv()
  try {
    assert.equal(runCli(['git', 'init'], env).code, 0)
    // simulate a memory store whose .git is lost (the risky scenario where
    // add -A would otherwise sweep the memory files into the code repo)
    await mkdir(join(env.cwd, '.rin'), { recursive: true })
    await writeFile(join(env.cwd, '.rin', 'secret.md'), 'private\n', 'utf8')
    await writeFile(join(env.cwd, 'code.txt'), 'public\n', 'utf8')

    assert.equal(runCli(['git', 'add', '-A'], env).code, 0)
    // guard auto-wrote .gitignore
    const ignore = await readFile(join(env.cwd, '.gitignore'), 'utf8')
    assert.match(ignore, /\.rin\//)
    const tracked = runCli(['git', 'ls-files'], env).stdout
    assert.doesNotMatch(tracked, /\.rin\//)
    assert.match(tracked, /code\.txt/)

    // even if memory gets force-added, push refuses
    const force = runCli(['git', 'add', '-f', '.rin/secret.md'], env)
    assert.equal(force.code, 0, force.stderr)
    const push = runCli(['git', 'push', 'origin', 'main'], env)
    assert.equal(push.code, 1)
    assert.match(push.stderr, /refusing to push: memory files/)
  } finally {
    await env.cleanup()
  }
})

test('rin init initializes memory + code repo + isolation; --memory-only skips the code repo', async () => {
  const env = await makeEnv()
  try {
    const init = runCli(['init'], env)
    assert.equal(init.code, 0, init.stderr)
    // code repository created
    const inside = runCli(['git', 'rev-parse', '--is-inside-work-tree'], env)
    assert.equal(inside.code, 0, inside.stderr)
    assert.equal(inside.stdout.trim(), 'true')
    // memory store created and isolated
    assert.ok((await stat(join(env.cwd, '.rin'))).isDirectory())
    assert.match(await readFile(join(env.cwd, '.gitignore'), 'utf8'), /\.rin\//)
  } finally {
    await env.cleanup()
  }
})

test('rin init --memory-only creates the store without a code repo', async () => {
  const env = await makeEnv()
  try {
    const init = runCli(['init', '--memory-only'], env)
    assert.equal(init.code, 0, init.stderr)
    assert.ok((await stat(join(env.cwd, '.rin'))).isDirectory())
    const inside = runCli(['git', 'rev-parse', '--is-inside-work-tree'], env)
    assert.notEqual(inside.stdout.trim(), 'true')
  } finally {
    await env.cleanup()
  }
})

test('rin init writes an AGENTS.md convention file for agent software', async () => {
  const env = await makeEnv()
  try {
    const init = runCli(['init'], env)
    assert.equal(init.code, 0, init.stderr)
    const agents = await readFile(join(env.cwd, 'AGENTS.md'), 'utf8')
    assert.match(agents, /rin/)
    assert.match(agents, /rin status/)
    assert.match(agents, /rin remember/)
    assert.match(agents, /<!-- rin:begin -->/)
    // idempotent: a second init does not overwrite it
    const before = await readFile(join(env.cwd, 'AGENTS.md'), 'utf8')
    runCli(['init'], env)
    const after = await readFile(join(env.cwd, 'AGENTS.md'), 'utf8')
    assert.equal(after, before)

    // a pre-existing AGENTS.md without the markers gets the rin section
    // appended; the original content is preserved verbatim
    const custom = '# My Project\n\nCustom conventions here.\n'
    await writeFile(join(env.cwd, 'AGENTS.md'), custom, 'utf8')
    const reinit = runCli(['init'], env)
    assert.equal(reinit.code, 0, reinit.stderr)
    assert.match(reinit.stdout, /appended the rin section/)
    const merged = await readFile(join(env.cwd, 'AGENTS.md'), 'utf8')
    assert.ok(merged.startsWith(custom), 'original content must come first untouched')
    assert.match(merged, /## 项目约定 — rin 记忆系统/)
    // once the markers are present, further inits change nothing
    runCli(['init'], env)
    const stable = await readFile(join(env.cwd, 'AGENTS.md'), 'utf8')
    assert.equal(stable, merged)
  } finally {
    await env.cleanup()
  }
})

test('remember --related merges web edges; read renders the 关联 section', async () => {
  const env = await makeEnv()
  try {
    runCli(['remember', 'target-a', '-t', 'Target A', '--content', '邻居正文'], env)
    const saved = runCli(['remember', 'main', '-t', 'Main', '--content', '主记忆', '--related', 'target-a,ghost/x'], env)
    assert.equal(saved.code, 0, saved.stderr)
    assert.match(saved.stdout, /saved main/)
    // dangling targets are warned but do not fail the write
    assert.match(saved.stdout, /以下关联 id 当前不存在/)
    assert.match(saved.stdout, /- ghost\/x/)

    const read = runCli(['read', 'main'], env)
    assert.equal(read.code, 0, read.stderr)
    assert.match(read.stdout, /## 关联/)
    assert.match(read.stdout, /- target-a — Target A/)
    assert.match(read.stdout, /- ghost\/x（缺失）/)

    const parsed = asJson(runCli(['read', 'main', '--json'], env)) as { related: Array<{ id: string; title?: string }> }
    assert.deepEqual(parsed.related, [{ id: 'target-a', title: 'Target A' }, { id: 'ghost/x' }])
  } finally {
    await env.cleanup()
  }
})

test('a 相关记忆 line written by hand (full-width colon) is parsed on read', async () => {
  const env = await makeEnv()
  try {
    runCli(['remember', 'sibling', '-t', 'Sibling', '--content', 'x'], env)
    runCli(['remember', 'note', '-t', 'Note', '--content', '结论在此\\n相关记忆：sibling'], env)
    const read = asJson(runCli(['read', 'note', '--json'], env)) as { node: { content: string }; related: Array<{ id: string }> }
    assert.equal(read.node.content, '结论在此\n相关记忆：sibling')
    assert.deepEqual(read.related.map(entry => entry.id), ['sibling'])
  } finally {
    await env.cleanup()
  }
})

test('--related is idempotent: rewriting the same edge does not duplicate it', async () => {
  const env = await makeEnv()
  try {
    runCli(['remember', 'peer', '-t', 'Peer', '--content', 'x'], env)
    runCli(['remember', 'n', '-t', 'N', '--content', 'v1', '--related', 'peer'], env)
    const again = runCli(['remember', 'n', '-t', 'N', '--content', 'v2\n相关记忆: peer', '--related', 'peer'], env)
    assert.equal(again.code, 0, again.stderr)
    const read = asJson(runCli(['read', 'n', '--json'], env)) as { node: { content: string }; related: Array<{ id: string }> }
    assert.equal((read.node.content.match(/相关记忆/g) ?? []).length, 1)
    assert.deepEqual(read.related.map(entry => entry.id), ['peer'])
  } finally {
    await env.cleanup()
  }
})

test('remember prints duplicate-sibling and spelling-variant warnings as hints', async () => {
  const env = await makeEnv()
  try {
    // a lone first write stays hint-free (v1 output shape)
    const first = runCli(['remember', 'dir/first', '-t', 'F', '--content', 'x'], env)
    assert.equal(first.code, 0, first.stderr)
    assert.doesNotMatch(first.stdout, /同目录|警告|提示/)

    // a same-directory sibling triggers the dedup hint
    const second = runCli(['remember', 'dir/second', '-t', 'S', '--content', 'y'], env)
    assert.equal(second.code, 0, second.stderr)
    assert.match(second.stdout, /同目录下已有记忆（同主题请用相同 id 更新而非新建）：/)
    assert.match(second.stdout, /- dir\/first/)
    assert.doesNotMatch(second.stdout, /拼写不同/)

    // a `-` vs `/` twin triggers the variant warning
    runCli(['remember', 'handoff-x', '-t', 'Flat', '--content', 'z'], env)
    const twin = runCli(['remember', 'handoff/x', '-t', 'Nested', '--content', 'w'], env)
    assert.equal(twin.code, 0, twin.stderr)
    assert.match(twin.stdout, /警告：已存在仅 \/ 与 - 拼写不同的疑似同主题记忆/)
    assert.match(twin.stdout, /- handoff-x/)
  } finally {
    await env.cleanup()
  }
})

test('nodes without edges keep the exact v1 remember/read output shape', async () => {
  const env = await makeEnv()
  try {
    const saved = runCli(['remember', 'plain', '-t', 'Plain', '--content', '普通记忆'], env)
    assert.equal(saved.code, 0, saved.stderr)
    assert.doesNotMatch(saved.stdout, /关联|同目录|警告|提示/)
    const read = runCli(['read', 'plain'], env)
    assert.equal(read.code, 0, read.stderr)
    assert.equal(read.stdout, '# Plain\n\n普通记忆\n')
    const parsed = asJson(runCli(['read', 'plain', '--json'], env)) as { related: unknown[] }
    assert.deepEqual(parsed.related, [])
  } finally {
    await env.cleanup()
  }
})
