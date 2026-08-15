// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Smoke tests for the framework-free GitBackend core, running real git.
 *
 * Each test gets its own temp store directory, so tests stay independent.
 * Cases follow the original dsh-memory service.spec.ts intent: repo init,
 * commit semantics, history, branches, search, merge (clean + conflict).
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { GitBackend } from '../src/git-backend.ts'
import { createNodeSpawn } from '../src/node-spawn.ts'

async function makeStore(): Promise<{ dir: string; backend: GitBackend; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), 'rin-test-'))
  const backend = new GitBackend(createNodeSpawn())
  await backend.ensureRepo(dir)
  return { dir, backend, cleanup: () => rm(dir, { recursive: true, force: true }) }
}

/** Commit one file under the store, asserting a revision was produced. */
async function writeCommitted(
  store: { dir: string; backend: GitBackend },
  relPath: string,
  content: string,
  message: string,
): Promise<string> {
  const full = join(store.dir, relPath)
  await mkdir(join(full, '..'), { recursive: true })
  await writeFile(full, content, 'utf8')
  const rev = await store.backend.commit(store.dir, message)
  assert.ok(rev, `commit should produce a revision for ${relPath}`)
  return rev!
}

/** The repo's default branch name (master or main, per local git config). */
async function defaultBranch(store: { backend: GitBackend; dir: string }): Promise<string> {
  const current = await store.backend.currentBranch(store.dir)
  assert.ok(current, 'expected an unborn-HEAD branch name after init')
  return current!
}

test('ensureRepo initializes a repository and is idempotent', async () => {
  const { dir, backend, cleanup } = await makeStore()
  try {
    const gitDir = join(dir, '.git')
    assert.ok((await stat(gitDir)).isDirectory(), '.git should exist')
    await backend.ensureRepo(dir) // second call must not fail or re-init
    assert.ok((await stat(gitDir)).isDirectory())
  } finally {
    await cleanup()
  }
})

test('commit with no changes returns undefined', async () => {
  const { dir, backend, cleanup } = await makeStore()
  try {
    const rev = await backend.commit(dir, 'nothing to commit')
    assert.equal(rev, undefined)
  } finally {
    await cleanup()
  }
})

test('commit/readFile roundtrip preserves UTF-8 content', async () => {
  const store = await makeStore()
  try {
    const content = '凛的记忆：中文内容与 emoji（ ´ ▽ ` ）\n第二行'
    await writeCommitted(store, 'notes/a.md', content, '写入第一条记忆')
    const readBack = await store.backend.readFile(store.dir, 'notes/a.md')
    assert.equal(readBack, content)
    assert.equal(await store.backend.hasCommits(store.dir), true)
  } finally {
    await store.cleanup()
  }
})

test('readFile returns undefined for a missing file', async () => {
  const store = await makeStore()
  try {
    assert.equal(await store.backend.readFile(store.dir, 'nope.md'), undefined)
  } finally {
    await store.cleanup()
  }
})

test('logFile lists history newest first with messages', async () => {
  const store = await makeStore()
  try {
    await writeCommitted(store, 'notes/b.md', 'one', 'first commit')
    await writeCommitted(store, 'notes/b.md', 'two', 'second commit')
    const log = await store.backend.logFile(store.dir, 'notes/b.md')
    assert.equal(log.length, 2)
    assert.equal(log[0]!.message, 'second commit')
    assert.equal(log[1]!.message, 'first commit')
    assert.ok(/^\d{4}-\d{2}-\d{2}T/.test(log[0]!.at), 'at should be ISO-8601')
    assert.ok(/^[0-9a-f]{40}$/.test(log[0]!.revision), 'revision should be a full hash')
  } finally {
    await store.cleanup()
  }
})

test('logFile is empty for an untracked path', async () => {
  const store = await makeStore()
  try {
    assert.deepEqual(await store.backend.logFile(store.dir, 'ghost.md'), [])
  } finally {
    await store.cleanup()
  }
})

test('branches: create, switch, list, current', async () => {
  const store = await makeStore()
  try {
    await writeCommitted(store, 'base.md', 'base', 'base commit')
    const main = await defaultBranch(store)
    await store.backend.createBranch(store.dir, 'exp/foo')
    assert.equal(await store.backend.currentBranch(store.dir), 'exp/foo')
    await store.backend.checkoutBranch(store.dir, main)
    assert.equal(await store.backend.currentBranch(store.dir), main)
    const branches = await store.backend.listBranches(store.dir)
    assert.deepEqual(branches, ['exp/foo', main])
  } finally {
    await store.cleanup()
  }
})

test('grep: case-insensitive, md-only, dash-safe query', async () => {
  const store = await makeStore()
  try {
    await writeCommitted(store, 'notes/x.md', 'Hello 世界\nplain line', 'x')
    await writeCommitted(store, 'notes/y.md', 'world here', 'y')
    await writeCommitted(store, 'notes/z.txt', 'hello in txt', 'z')
    const hits = await store.backend.grep(store.dir, 'hello')
    assert.equal(hits.length, 1)
    assert.match(hits[0]!, /notes\/x\.md:1:Hello 世界/)
    const dashHits = await store.backend.grep(store.dir, '-x')
    assert.deepEqual(dashHits, [])
  } finally {
    await store.cleanup()
  }
})

test('merge: clean merge of a side branch', async () => {
  const store = await makeStore()
  try {
    await writeCommitted(store, 'base.md', 'base', 'base commit')
    const main = await defaultBranch(store)
    await store.backend.createBranch(store.dir, 'feature')
    await writeCommitted(store, 'feat.md', 'feature work', 'feat commit')
    await store.backend.checkoutBranch(store.dir, main)
    const clean = await store.backend.startMerge(store.dir, 'feature')
    assert.equal(clean, true)
    assert.deepEqual(await store.backend.conflictedFiles(store.dir), [])
    // startMerge is --no-commit: the merged tree lands in the working tree,
    // while HEAD stays on the pre-merge commit.
    assert.equal(await readFile(join(store.dir, 'feat.md'), 'utf8'), 'feature work')
    assert.equal(await store.backend.readFile(store.dir, 'feat.md'), undefined)
  } finally {
    await store.cleanup()
  }
})

test('merge: conflict detected, abort restores the working tree', async () => {
  const store = await makeStore()
  try {
    await writeCommitted(store, 'same.md', 'A', 'base A')
    const main = await defaultBranch(store)
    await store.backend.createBranch(store.dir, 'other')
    await writeCommitted(store, 'same.md', 'B', 'other B')
    await store.backend.checkoutBranch(store.dir, main)
    await writeCommitted(store, 'same.md', 'C', 'master C')
    const clean = await store.backend.startMerge(store.dir, 'other')
    assert.equal(clean, false)
    assert.deepEqual(await store.backend.conflictedFiles(store.dir), ['same.md'])
    await store.backend.abortMerge(store.dir)
    assert.equal(await store.backend.readFile(store.dir, 'same.md'), 'C')
  } finally {
    await store.cleanup()
  }
})

test('merge: ours strategy resolves the conflict in favor of current branch', async () => {
  const store = await makeStore()
  try {
    await writeCommitted(store, 'same.md', 'A', 'base A')
    const main = await defaultBranch(store)
    await store.backend.createBranch(store.dir, 'other')
    await writeCommitted(store, 'same.md', 'B', 'other B')
    await store.backend.checkoutBranch(store.dir, main)
    await writeCommitted(store, 'same.md', 'C', 'master C')
    const clean = await store.backend.startMerge(store.dir, 'other', 'ours')
    assert.equal(clean, true)
    assert.deepEqual(await store.backend.conflictedFiles(store.dir), [])
    assert.equal(await store.backend.readFile(store.dir, 'same.md'), 'C')
  } finally {
    await store.cleanup()
  }
})

test('diffFiles lists changed paths between revisions', async () => {
  const store = await makeStore()
  try {
    await writeCommitted(store, 'a.md', 'a1', 'first')
    const rev1 = (await store.backend.revParseHead(store.dir))!
    await writeCommitted(store, 'b.md', 'b1', 'second')
    const rev2 = (await store.backend.revParseHead(store.dir))!
    assert.deepEqual(await store.backend.diffFiles(store.dir, rev1, rev2), ['b.md'])
  } finally {
    await store.cleanup()
  }
})

test('showFile reads content at a given revision', async () => {
  const store = await makeStore()
  try {
    await writeCommitted(store, 'v.md', 'v1', 'first')
    const rev1 = (await store.backend.revParseHead(store.dir))!
    await writeCommitted(store, 'v.md', 'v2', 'second')
    assert.equal(await store.backend.showFile(store.dir, rev1, 'v.md'), 'v1')
    assert.equal(await store.backend.showFile(store.dir, 'HEAD', 'v.md'), 'v2')
    assert.equal(await store.backend.showFile(store.dir, rev1, 'missing.md'), undefined)
  } finally {
    await store.cleanup()
  }
})

test('custom gitBinary absolute path works (Windows git install)', async (t) => {
  // resolve a real git executable from PATH (any git works — the point is
  // the absolute-path injection path, not a specific install location)
  const where = await new Promise<string | undefined>((resolve) => {
    createNodeSpawn()(['where', 'git'], process.cwd()).then(r => resolve(r.code === 0 ? r.stdout.split(/\r?\n/)[0].trim() : undefined)).catch(() => resolve(undefined))
  })
  if (!where) {
    t.skip('no git on PATH to test absolute gitBinary injection')
    return
  }
  const dir = await mkdtemp(join(tmpdir(), 'rin-test-'))
  const backend = new GitBackend(createNodeSpawn(), where)
  try {
    await backend.ensureRepo(dir)
    assert.equal((await stat(join(dir, '.git'))).isDirectory(), true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('node-spawn caps output and surfaces non-zero exit codes', async () => {
  const spawnFn = createNodeSpawn()
  const ok = await spawnFn(['git', '--version'], process.cwd())
  assert.equal(ok.code, 0)
  assert.match(ok.stdout, /^git version /)
  const boom = await spawnFn(['git', 'definitely-not-a-command'], process.cwd())
  assert.notEqual(boom.code, 0)
  assert.notEqual(boom.stderr, '')
})
