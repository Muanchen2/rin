// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Concurrency stress test for the `rin` CLI: many real processes writing the
 * same store at once, then a full integrity audit.
 *
 * Two modes:
 *   pure   — every process writes its own nodes; all must survive, each with
 *            exactly one `created` commit.
 *   mixed  — every process runs a write/archive/unarchive/remove sequence;
 *            survivors and deletions must match exactly.
 *
 * Usage: node scripts/concurrency-stress.ts [pure|mixed] [procs] [per]
 *   Defaults: pure 8 3
 *
 * Audit: all expected nodes present, per-node timelines exact, `git fsck
 * --strict` clean, no leftover write lock in the temp dir, and the store is
 * still writable afterwards.
 */

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url))
const mode = process.argv[2] ?? 'pure'
const procs = Number(process.argv[3] ?? 8)
const per = Number(process.argv[4] ?? 3)

interface RunResult {
  code: number | null
  stdout: string
  stderr: string
}

function run(args: readonly string[], cwd: string): Promise<RunResult> {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd, windowsHide: true })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString() })
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
    child.on('close', code => resolve({ code, stdout, stderr }))
  })
}

function runGit(args: readonly string[], cwd: string): Promise<RunResult> {
  return new Promise(resolve => {
    const child = spawn('git', args, { cwd, windowsHide: true })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString() })
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
    child.on('close', code => resolve({ code, stdout, stderr }))
  })
}

const results: Array<{ label: string; ok: boolean; detail: string }> = []
function check(label: string, ok: boolean, detail = ''): void {
  results.push({ label, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail === '' ? '' : ` — ${detail}`}`)
}

async function main(): Promise<void> {
  const startedAt = Date.now()
  const cwd = await mkdtemp(join(tmpdir(), 'rin-stress-'))
  const storeDir = join(cwd, '.dsh-memory')
  console.log(`mode=${mode} procs=${procs} per=${per} store=${storeDir}`)
  console.log('spawning processes…')

  if (mode === 'pure') {
    const ids: string[] = []
    const jobs: Array<Promise<RunResult>> = []
    for (let p = 0; p < procs; p++) {
      for (let i = 0; i < per; i++) {
        const id = `p${p}/n${i}`
        ids.push(id)
        jobs.push(run(['remember', id, '-t', id, '--content', `content of ${id}`, '-m', `write ${id}`], cwd))
      }
    }
    const outcomes = await Promise.all(jobs)
    if (process.env.RIN_LOCK_DEBUG === '1') {
      for (const [index, outcome] of outcomes.entries()) {
        const trying = outcome.stderr.split('\n').find(line => line.includes('trying'))
        console.log(`[proc ${index}] exit=${outcome.code} ${trying ?? '(no trying line)'}`)
      }
    }
    const failed = outcomes.filter(o => o.code !== 0)
    if (failed.length > 0 && process.env.RIN_LOCK_DEBUG === '1') {
      for (const f of failed) {
        console.log('--- failed process full stderr ---')
        console.log(f.stderr)
      }
    }
    check(`all ${jobs.length} writes exited 0`, failed.length === 0,
      failed.length === 0 ? '' : failed.map(f => `[${f.stderr.trim().split('\n').filter(l => !l.includes('[lock]')).join(' ').slice(0, 400)}]`).join(' | '))

    const listRaw = await run(['list', '--json'], cwd)
    const listed = JSON.parse(listRaw.stdout) as string[]
    const missing = ids.filter(id => !listed.includes(id))
    check(`all ${ids.length} nodes listed`, missing.length === 0, missing.join(', '))

    let badTimeline = 0
    let firstBad = ''
    for (const id of ids) {
      const t = JSON.parse((await run(['timeline', id, '--json'], cwd)).stdout) as Array<{ action: string }>
      if (t.length !== 1 || t[0]!.action !== 'created') {
        badTimeline++
        if (firstBad === '') firstBad = `${id}: ${JSON.stringify(t)}`
      }
    }
    check('every node has exactly one created commit', badTimeline === 0, firstBad)

    const commits = JSON.parse((await run(['log', '--json'], cwd)).stdout) as unknown[]
    check(`commit count = ${ids.length}`, commits.length === ids.length, `got ${commits.length}`)
  } else if (mode === 'mixed') {
    const survivors: string[] = []
    const removed: string[] = []
    const jobs: Array<Promise<RunResult>> = []
    for (let p = 0; p < procs; p++) {
      const keep = `mix/${p}/keep`
      const gone = `mix/${p}/gone`
      survivors.push(keep)
      removed.push(gone)
      jobs.push((async () => {
        const steps: Array<[string[], string]> = [
          // NOTE: contents must differ per node — git's rename detection (and
          // log --follow) treats identical contents as rename candidates, so
          // identical nodes would entangle each other's timelines.
          [['remember', keep, '-t', keep, '--content', `keep content of ${keep}`, '-m', `write ${keep}`], `remember ${keep}`],
          [['archive', keep], `archive ${keep}`],
          [['unarchive', keep], `unarchive ${keep}`],
          [['remember', gone, '-t', gone, '--content', `gone content of ${gone}`, '-m', `write ${gone}`], `remember ${gone}`],
          [['remove', gone], `remove ${gone}`],
        ]
        for (const [args, label] of steps) {
          const r = await run(args, cwd)
          if (r.code !== 0) return { label, code: r.code, stdout: r.stdout, stderr: r.stderr }
        }
        return { label: 'ok', code: 0, stdout: '', stderr: '' }
      })())
    }
    const outcomes = await Promise.all(jobs)
    const failed = outcomes.filter(o => o.code !== 0)
    check(`all ${procs} mixed sequences exited 0`, failed.length === 0,
      failed.length === 0 ? '' : failed.map(f => `${f.label}: ${f.stderr.trim().slice(0, 120)}`).join(' | '))

    const listRaw = await run(['list', '--json'], cwd)
    const listed = JSON.parse(listRaw.stdout) as string[]
    const missingSurvivors = survivors.filter(id => !listed.includes(id))
    check('all kept nodes present after unarchive', missingSurvivors.length === 0, missingSurvivors.join(', '))
    const leftover = removed.filter(id => listed.includes(id))
    check('all removed nodes are gone', leftover.length === 0, leftover.join(', '))

    let badTimeline = 0
    const badDetails: string[] = []
    for (const id of survivors) {
      const t = JSON.parse((await run(['timeline', id, '--json'], cwd)).stdout) as Array<{ action: string; message: string }>
      if (t.length !== 3) {
        badTimeline++
        if (badDetails.length < 5) badDetails.push(`${id}: ${JSON.stringify(t.map(e => e.message))}`)
      }
    }
    check('every kept node has created+archive+unarchive timeline', badTimeline === 0, `${badTimeline} bad${badDetails.length === 0 ? '' : ` — ${badDetails.join(' | ')}`}`)
  } else {
    console.error(`unknown mode "${mode}" — use pure or mixed`)
    process.exitCode = 2
    return
  }

  // integrity audit, independent of mode
  const fsck = await runGit(['fsck', '--strict'], storeDir)
  check('git fsck --strict clean', fsck.code === 0, fsck.stderr.trim().slice(0, 200))

  const digest = createHash('sha1').update(storeDir.toLowerCase()).digest('hex').slice(0, 16)
  const lockPath = join(tmpdir(), `rin-${digest}.lock`)
  const { access } = await import('node:fs/promises')
  let lockLeft = true
  try {
    await access(lockPath)
  } catch {
    lockLeft = false
  }
  check('no leftover write lock', !lockLeft, lockPath)

  const lastWrite = await run(['remember', 'audit/after', '--content', 'post-audit', '-m', 'audit'], cwd)
  check('store writable after the storm', lastWrite.code === 0, lastWrite.stderr.trim().slice(0, 120))

  const passed = results.filter(r => r.ok).length
  const failedCount = results.length - passed
  console.log(`\n${passed}/${results.length} checks passed in ${((Date.now() - startedAt) / 1000).toFixed(1)}s`)
  await rm(cwd, { recursive: true, force: true })
  process.exitCode = failedCount === 0 ? 0 : 1
}

await main()
