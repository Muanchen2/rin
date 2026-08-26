// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Tests for the framework-free MemoryService over real git.
 *
 * Every test builds its own temp workspace AND a temp central root, so the
 * real `~/.dsh/memory` is never touched. Cases mirror the original
 * dsh-memory service.spec.ts intent: write/read/list/timeline semantics,
 * id/branch validation, chain walking, branch/merge lifecycle, search
 * ranking, and the serializeWrite write lock.
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { GitBackend } from '../src/git-backend.ts'
import { MemoryService, appendRelatedIds, parseRelatedIds, similarIds, variantIds } from '../src/memory-service.ts'
import { createNodeSpawn } from '../src/node-spawn.ts'

interface TestBed {
  service: MemoryService
  workspace: string
  central: string
  cleanup: () => Promise<void>
}

async function makeService(): Promise<TestBed> {
  const root = await mkdtemp(join(tmpdir(), 'rin-ms-'))
  const workspace = join(root, 'workspace')
  const central = join(root, 'central')
  await mkdir(workspace, { recursive: true })
  const service = new MemoryService(new GitBackend(createNodeSpawn()), { centralRoot: central })
  return { service, workspace, central, cleanup: () => rm(root, { recursive: true, force: true }) }
}

async function rememberNode(
  bed: TestBed,
  scope: 'workspace' | 'central',
  id: string,
  title: string,
  content: string,
  message?: string,
): Promise<void> {
  const result = await bed.service.remember(scope, scope === 'workspace' ? bed.workspace : undefined, {
    id,
    title,
    content,
    message,
  })
  assert.equal(result.node.id, id)
  assert.equal(result.node.title, title)
  assert.equal(result.node.scope, scope)
}

/** The store's default branch name (master or main, per local git config). */
async function defaultBranch(bed: TestBed): Promise<string> {
  const current = await bed.service.currentBranch('workspace', bed.workspace)
  assert.ok(current, 'expected a branch name after init')
  return current!
}

test('records, reads, lists, and timelines nodes in a workspace store', async () => {
  const bed = await makeService()
  try {
    await rememberNode(bed, 'workspace', 'a', 'Alpha', 'alpha content')
    await rememberNode(bed, 'workspace', 'b', 'Beta', 'beta content')
    assert.deepEqual(await bed.service.list('workspace', bed.workspace), ['a', 'b'])

    const read = await bed.service.read('workspace', bed.workspace, 'a')
    assert.ok(read)
    assert.equal(read.node.title, 'Alpha')
    assert.equal(read.node.content, 'alpha content')
    assert.equal(read.node.branch, 'default')
    assert.equal(read.timeline.length, 1)
    assert.equal(read.timeline[0]!.action, 'created')
    assert.equal(read.timeline[0]!.message, 'memory: Alpha')
  } finally {
    await bed.cleanup()
  }
})

test('returns the complete change history of a node, newest first', async () => {
  const bed = await makeService()
  try {
    await rememberNode(bed, 'workspace', 'a', 'Alpha', 'v1', 'first version')
    await rememberNode(bed, 'workspace', 'a', 'Alpha', 'v2', 'second version')
    const read = await bed.service.read('workspace', bed.workspace, 'a')
    assert.ok(read)
    assert.equal(read.node.content, 'v2')
    assert.equal(read.timeline.length, 2)
    assert.equal(read.timeline[0]!.action, 'updated')
    assert.equal(read.timeline[0]!.message, 'second version')
    assert.equal(read.timeline[1]!.action, 'created')
    assert.equal(read.timeline[1]!.message, 'first version')
    assert.ok(/^[0-9a-f]{40}$/.test(read.timeline[0]!.revision))
  } finally {
    await bed.cleanup()
  }
})

test('serves the central store without a workspace path', async () => {
  const bed = await makeService()
  try {
    await rememberNode(bed, 'central', 'tool/git', 'Git 路径', '/usr/bin/git')
    const read = await bed.service.read('central', undefined, 'tool/git')
    assert.ok(read)
    assert.equal(read.node.content, '/usr/bin/git')
    assert.deepEqual(await bed.service.list('central', undefined), ['tool/git'])
  } finally {
    await bed.cleanup()
  }
})

test('returns undefined when reading a missing id', async () => {
  const bed = await makeService()
  try {
    assert.equal(await bed.service.read('workspace', bed.workspace, 'ghost'), undefined)
    assert.equal(await bed.service.read('central', undefined, 'ghost'), undefined)
  } finally {
    await bed.cleanup()
  }
})

test('lists an absent store as empty and initializes it on first write', async () => {
  const bed = await makeService()
  try {
    assert.deepEqual(await bed.service.list('workspace', bed.workspace), [])
    await rememberNode(bed, 'workspace', 'x', 'X', 'x content')
    assert.deepEqual(await bed.service.list('workspace', bed.workspace), ['x'])
  } finally {
    await bed.cleanup()
  }
})

test('rejects a workspace-scoped operation without a workspace path', async () => {
  const bed = await makeService()
  try {
    await assert.rejects(
      bed.service.remember('workspace', undefined, { id: 'x', title: 'X', content: 'x' }),
      /workspace path is required/,
    )
  } finally {
    await bed.cleanup()
  }
})

test('stores and lists hierarchical ids as nested paths', async () => {
  const bed = await makeService()
  try {
    await rememberNode(bed, 'workspace', 'bugfix/alpha', 'Fix Alpha', 'fixed')
    const read = await bed.service.read('workspace', bed.workspace, 'bugfix/alpha')
    assert.ok(read)
    assert.equal(read.node.id, 'bugfix/alpha')
    assert.deepEqual(await bed.service.list('workspace', bed.workspace, 'bugfix/'), ['bugfix/alpha'])
  } finally {
    await bed.cleanup()
  }
})

test('scans nested directories recursively and ignores .git and README.md', async () => {
  const bed = await makeService()
  try {
    await rememberNode(bed, 'workspace', 'dir/sub/node', 'Nested', 'deep')
    await writeFile(join(bed.workspace, '.rin', 'README.md'), '# store readme\n', 'utf8')
    await writeFile(join(bed.workspace, '.rin', 'dir', 'plain.txt'), 'not a node', 'utf8')
    const ids = await bed.service.list('workspace', bed.workspace)
    assert.deepEqual(ids, ['dir/sub/node'])
  } finally {
    await bed.cleanup()
  }
})

test('rejects ids with traversal, absolute, trailing, empty, or backslash segments', async () => {
  const bed = await makeService()
  try {
    for (const bad of ['..', '../escape', 'a/../b', '/absolute', 'trailing/', 'a//b', 'a\\b', '', ' spaced ']) {
      await assert.rejects(
        bed.service.remember('workspace', bed.workspace, { id: bad, title: 'T', content: 'c' }),
        /invalid id/,
        `id "${bad}" should be rejected`,
      )
    }
  } finally {
    await bed.cleanup()
  }
})

test('rejects Windows reserved device names in id segments', async () => {
  const bed = await makeService()
  try {
    for (const bad of ['con', 'CON', 'con/x', 'prn', 'aux/y', 'nul', 'com1/z', 'lpt9/w', 'con.txt']) {
      await assert.rejects(
        bed.service.remember('workspace', bed.workspace, { id: bad, title: 'T', content: 'c' }),
        /invalid id/,
        `id "${bad}" should be rejected on Windows`,
      )
    }
    // ordinary ids with those letters must still pass
    await rememberNode(bed, 'workspace', 'config/console', 'Config', 'fine')
    await rememberNode(bed, 'workspace', 'common', 'Common', 'fine')
  } finally {
    await bed.cleanup()
  }
})

test('walks the ancestor chain: nearest first, skipping and never creating absent levels', async () => {
  const bed = await makeService()
  try {
    const deep = join(bed.workspace, 'l1', 'l2')
    await mkdir(deep, { recursive: true })
    const deepStore = join(deep, '.rin')
    await new GitBackend(createNodeSpawn()).ensureRepo(deepStore)
    await rememberNode(bed, 'workspace', 'near', 'Near', 'n') // store at workspace level
    const stores = await bed.service.ancestorStores(deep)
    assert.deepEqual(stores, [deepStore, join(bed.workspace, '.rin')])
    // levels between workspace and deep were never materialized
    await assert.rejects(stat(join(bed.workspace, 'l1', '.rin')), /ENOENT/)
  } finally {
    await bed.cleanup()
  }
})

test('branches, lists, and switches branches of a store', async () => {
  const bed = await makeService()
  try {
    await rememberNode(bed, 'workspace', 'a', 'Alpha', 'v1')
    const main = await defaultBranch(bed)
    await bed.service.branch('workspace', bed.workspace, 'exp/one')
    assert.equal(await bed.service.currentBranch('workspace', bed.workspace), 'exp/one')
    await bed.service.checkout('workspace', bed.workspace, main)
    assert.equal(await bed.service.currentBranch('workspace', bed.workspace), main)
    assert.deepEqual(await bed.service.listBranches('workspace', bed.workspace), [main, 'exp/one'].sort())
  } finally {
    await bed.cleanup()
  }
})

test('rejects branch names that violate the naming rule, before touching git', async () => {
  const bed = await makeService()
  try {
    for (const bad of ['', 'UPPER', 'under_score', '中文', 'a b', '-x', 'x-', 'a//b', 'a/']) {
      await assert.rejects(
        bed.service.branch('workspace', bed.workspace, bad),
        /invalid|empty/,
        `branch "${bad}" should be rejected`,
      )
    }
  } finally {
    await bed.cleanup()
  }
})

test('removes a node permanently while keeping its history', async () => {
  const bed = await makeService()
  try {
    await rememberNode(bed, 'workspace', 'gone', 'Gone', 'content')
    await bed.service.remove('workspace', bed.workspace, 'gone')
    assert.equal(await bed.service.read('workspace', bed.workspace, 'gone'), undefined)
    assert.deepEqual(await bed.service.list('workspace', bed.workspace), [])
    // the removal itself is a committed, revertable change
    const timeline = await bed.service.timeline('workspace', bed.workspace, 'gone')
    assert.deepEqual(timeline.map(entry => entry.message), ['memory: remove gone', 'memory: Gone'])
    assert.equal(timeline[0]!.action, 'updated')
    assert.equal(timeline[1]!.action, 'created')
  } finally {
    await bed.cleanup()
  }
})

test('removing a missing node throws without touching the store', async () => {
  const bed = await makeService()
  try {
    await assert.rejects(bed.service.remove('workspace', bed.workspace, 'nope'), /no memory "nope" to remove/)
  } finally {
    await bed.cleanup()
  }
})

test('archives a node out of the active listing and restores it on unarchive', async () => {
  const bed = await makeService()
  try {
    await rememberNode(bed, 'workspace', 'old', 'Old', 'stale')
    const archived = await bed.service.archive('workspace', bed.workspace, 'old')
    assert.equal(archived.id, 'archive/old')
    assert.deepEqual(await bed.service.list('workspace', bed.workspace), [])
    assert.deepEqual(await bed.service.list('workspace', bed.workspace, 'archive/'), ['archive/old'])
    const readArchived = await bed.service.read('workspace', bed.workspace, 'archive/old')
    assert.ok(readArchived)
    assert.equal(readArchived.node.title, 'Old')
    const restored = await bed.service.unarchive('workspace', bed.workspace, 'old')
    assert.equal(restored.id, 'old')
    assert.deepEqual(await bed.service.list('workspace', bed.workspace), ['old'])
  } finally {
    await bed.cleanup()
  }
})

test('unarchive accepts the bare id and rejects missing archives', async () => {
  const bed = await makeService()
  try {
    await rememberNode(bed, 'workspace', 'x', 'X', 'x')
    await bed.service.archive('workspace', bed.workspace, 'x')
    await bed.service.unarchive('workspace', bed.workspace, 'archive/x')
    assert.deepEqual(await bed.service.list('workspace', bed.workspace), ['x'])
    await assert.rejects(bed.service.unarchive('workspace', bed.workspace, 'ghost'), /no archived memory/)
    await assert.rejects(bed.service.archive('workspace', bed.workspace, 'ghost'), /no memory "ghost" to archive/)
  } finally {
    await bed.cleanup()
  }
})

test('serializes concurrent writes so every write lands as its own commit', async () => {
  const bed = await makeService()
  try {
    const writes = await Promise.all([
      bed.service.remember('workspace', bed.workspace, { id: 'a', title: 'A', content: 'v1', message: 'write 1' }),
      bed.service.remember('workspace', bed.workspace, { id: 'a', title: 'A', content: 'v2', message: 'write 2' }),
    ])
    assert.equal(writes.length, 2)
    const read = await bed.service.read('workspace', bed.workspace, 'a')
    assert.ok(read)
    assert.equal(read.node.content, 'v2')
    assert.equal(read.timeline.length, 2, 'each write must land as its own commit')
    assert.equal(read.timeline[0]!.message, 'write 2')
    assert.equal(read.timeline[1]!.message, 'write 1')
  } finally {
    await bed.cleanup()
  }
})

test('merges a branch cleanly and reports the brought-in nodes', async () => {
  const bed = await makeService()
  try {
    await rememberNode(bed, 'workspace', 'base', 'Base', 'base')
    const main = await defaultBranch(bed)
    await bed.service.branch('workspace', bed.workspace, 'feature')
    await rememberNode(bed, 'workspace', 'added', 'Added', 'new work')
    await bed.service.checkout('workspace', bed.workspace, main)
    const result = await bed.service.merge('workspace', bed.workspace, 'feature')
    assert.deepEqual(result.conflicts, [])
    assert.deepEqual(result.merged, ['added'])
    assert.ok(await bed.service.read('workspace', bed.workspace, 'added'))
  } finally {
    await bed.cleanup()
  }
})

test('rolls back a conflicting merge, reports both sides, and merges after reconciliation', async () => {
  const bed = await makeService()
  try {
    await rememberNode(bed, 'workspace', 'same', 'Same', 'base')
    const main = await defaultBranch(bed)
    await bed.service.branch('workspace', bed.workspace, 'other')
    await rememberNode(bed, 'workspace', 'same', 'Same', 'other side')
    await bed.service.checkout('workspace', bed.workspace, main)
    await rememberNode(bed, 'workspace', 'same', 'Same', 'main side')
    const result = await bed.service.merge('workspace', bed.workspace, 'other')
    assert.deepEqual(result.merged, [])
    assert.equal(result.conflicts.length, 1)
    assert.equal(result.conflicts[0]!.id, 'same')
    assert.match(result.conflicts[0]!.toContent, /main side/)
    assert.match(result.conflicts[0]!.fromContent, /other side/)
    // the failed merge was rolled back: the current branch keeps its version
    const read = await bed.service.read('workspace', bed.workspace, 'same')
    assert.ok(read)
    assert.equal(read.node.content, 'main side')
    // reconcile and retry, keeping the reconciled mainline version
    await rememberNode(bed, 'workspace', 'same', 'Same', 'combined')
    const retry = await bed.service.merge('workspace', bed.workspace, 'other', 'ours')
    assert.deepEqual(retry.conflicts, [])
    const after = await bed.service.read('workspace', bed.workspace, 'same')
    assert.ok(after)
    assert.equal(after.node.content, 'combined')
  } finally {
    await bed.cleanup()
  }
})

test('resolves a conflict in favor of the merged branch with the theirs strategy', async () => {
  const bed = await makeService()
  try {
    await rememberNode(bed, 'workspace', 'same', 'Same', 'base')
    const main = await defaultBranch(bed)
    await bed.service.branch('workspace', bed.workspace, 'other')
    await rememberNode(bed, 'workspace', 'same', 'Same', 'other side')
    await bed.service.checkout('workspace', bed.workspace, main)
    await rememberNode(bed, 'workspace', 'same', 'Same', 'main side')
    const result = await bed.service.merge('workspace', bed.workspace, 'other', 'theirs')
    assert.deepEqual(result.conflicts, [])
    assert.deepEqual(result.merged, ['same'])
    const read = await bed.service.read('workspace', bed.workspace, 'same')
    assert.ok(read)
    assert.equal(read.node.content, 'other side')
  } finally {
    await bed.cleanup()
  }
})

test('searches node bodies case-insensitively and ranks by match count', async () => {
  const bed = await makeService()
  try {
    await rememberNode(bed, 'workspace', 'a', 'Alpha', 'one hit here\nnothing else')
    await rememberNode(bed, 'workspace', 'b', 'Beta', 'hit once\nhit twice\nhit thrice')
    const hits = await bed.service.search('workspace', bed.workspace, 'HIT')
    assert.equal(hits.length, 2)
    assert.equal(hits[0]!.id, 'b')
    assert.equal(hits[0]!.matchCount, 3)
    assert.equal(hits[0]!.title, 'Beta')
    assert.equal(hits[1]!.id, 'a')
    assert.equal(hits[1]!.matchCount, 1)
    assert.match(hits[1]!.snippet, /one hit here/)
    assert.deepEqual(await bed.service.search('workspace', bed.workspace, ''), [])
  } finally {
    await bed.cleanup()
  }
})

test('excludes archived nodes from search results', async () => {
  const bed = await makeService()
  try {
    await rememberNode(bed, 'workspace', 'live', 'Live', 'needle in active node')
    await rememberNode(bed, 'workspace', 'dead', 'Dead', 'needle in archived node')
    await bed.service.archive('workspace', bed.workspace, 'dead')
    const hits = await bed.service.search('workspace', bed.workspace, 'needle')
    assert.deepEqual(hits.map(hit => hit.id), ['live'])
  } finally {
    await bed.cleanup()
  }
})

test('searches the ancestor chain and the central store', async () => {
  const bed = await makeService()
  try {
    const deep = join(bed.workspace, 'l1', 'l2')
    await mkdir(deep, { recursive: true })
    // central store gets a hit (searched last)
    await rememberNode(bed, 'central', 'shared', 'Shared', 'needle in central')
    // workspace store gets a hit (searched first)
    await rememberNode(bed, 'workspace', 'near', 'Near', 'needle in workspace')
    const found = await bed.service.searchChain(deep, 'needle')
    assert.equal(found.length, 2)
    assert.equal(found[0]!.store, join(bed.workspace, '.rin'))
    assert.equal(found[1]!.store, bed.central)
    assert.equal(found[0]!.hits[0]!.id, 'near')
    assert.equal(found[1]!.hits[0]!.id, 'shared')
  } finally {
    await bed.cleanup()
  }
})

test('readChain resolves nearest store first, falling back to central', async () => {
  const bed = await makeService()
  try {
    const deep = join(bed.workspace, 'l1', 'l2')
    await mkdir(deep, { recursive: true })
    await rememberNode(bed, 'central', 'dup', 'Central Dup', 'central version')
    await rememberNode(bed, 'workspace', 'dup', 'Workspace Dup', 'workspace version')
    const found = await bed.service.readChain(deep, 'dup')
    assert.ok(found)
    assert.equal(found.store, join(bed.workspace, '.rin'))
    assert.equal(found.node.content, 'workspace version')
    const onlyCentral = await bed.service.readChain(deep, 'shared-only')
    assert.equal(onlyCentral, undefined)
    await rememberNode(bed, 'central', 'shared-only', 'Shared', 'central only')
    const fallback = await bed.service.readChain(deep, 'shared-only')
    assert.ok(fallback)
    assert.equal(fallback.store, bed.central)
    assert.equal(fallback.node.scope, 'central')
  } finally {
    await bed.cleanup()
  }
})

test('listChain and loadChain enumerate every committed store with content', async () => {
  const bed = await makeService()
  try {
    await rememberNode(bed, 'workspace', 'w1', 'W1', 'workspace node')
    await rememberNode(bed, 'central', 'c1', 'C1', 'central node')
    const chain = await bed.service.listChain(bed.workspace)
    assert.equal(chain.length, 2)
    assert.deepEqual(chain[0]!.ids, ['w1'])
    assert.deepEqual(chain[1]!.ids, ['c1'])
    const loaded = await bed.service.loadChain(bed.workspace)
    assert.equal(loaded.length, 2)
    assert.equal(loaded[0]!.scope, 'workspace')
    assert.equal(loaded[0]!.nodes[0]!.id, 'w1')
    assert.equal(loaded[1]!.scope, 'central')
    assert.equal(loaded[1]!.nodes[0]!.id, 'c1')
  } finally {
    await bed.cleanup()
  }
})

test('parseRelatedIds reads half- and full-width colons, trims, and deduplicates', () => {
  assert.deepEqual(parseRelatedIds('正文\n相关记忆: a, b、c'), ['a', 'b', 'c'])
  assert.deepEqual(parseRelatedIds('正文\n相关记忆：a，b'), ['a', 'b'])
  assert.deepEqual(parseRelatedIds('相关记忆: a, a, b'), ['a', 'b'])
  assert.deepEqual(parseRelatedIds('相关记忆:a'), ['a'])
  assert.deepEqual(parseRelatedIds('没有关联行'), [])
  assert.deepEqual(parseRelatedIds('相关记忆: '), [])
  // first matching line wins, mirroring the harness renderer
  assert.deepEqual(parseRelatedIds('相关记忆: first\n其他\n相关记忆: second'), ['first'])
})

test('appendRelatedIds merges into the existing line without duplicates, or appends one', () => {
  assert.equal(appendRelatedIds('正文 v1', ['a', 'b']), '正文 v1\n相关记忆: a, b')
  // merges into an existing line, keeping the rest of the body untouched
  const withLine = '目标: x\n进度: y\n相关记忆: a\n尾部'
  assert.equal(appendRelatedIds(withLine, ['b', 'a']), '目标: x\n进度: y\n相关记忆: a, b\n尾部')
  // already-present ids change nothing
  assert.equal(appendRelatedIds('相关记忆: a, b', ['a']), '相关记忆: a, b')
  // full-width colon line gets merged in place
  assert.equal(appendRelatedIds('相关记忆：a', ['b']), '相关记忆：a, b')
  // trailing newline of the body is not duplicated
  assert.equal(appendRelatedIds('正文\n', ['a']), '正文\n相关记忆: a')
  // ids containing `$` survive the merge
  assert.equal(appendRelatedIds('正文', ['a$b']), '正文\n相关记忆: a$b')
})

test('variantIds folds - vs / boundaries; similarIds matches exact siblings only', () => {
  const ids = ['handoff-x', 'handoff/x', 'other', 'env/a-b', 'env/a/b']
  assert.deepEqual(variantIds(ids, 'handoff-x'), ['handoff/x'])
  assert.deepEqual(variantIds(ids, 'env/a-b'), ['env/a/b'])
  assert.deepEqual(variantIds(ids, 'other'), [])
  // same-directory siblings: parent path must match exactly
  assert.deepEqual(similarIds(ids, 'handoff-x'), ['other'])
  // `env/a/b` sits in env/a, NOT in env — a boundary twin is not a sibling
  assert.deepEqual(similarIds(ids, 'env/a-b'), [])
  assert.deepEqual(similarIds(['root-a', 'root-b', 'env/c'], 'root-a'), ['root-b'])
  assert.deepEqual(similarIds([...ids, 'env/a/x'], 'env/a/b'), ['env/a/x'])
})
