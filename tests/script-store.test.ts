// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Unit tests for the script repository storage core: comment-header parsing,
 * id validation, interpreter selection, and argv shaping. Repository behavior
 * over real git is covered end-to-end in cli.test.ts.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  interpretersFor,
  parseScriptHeader,
  runArgvFor,
  scriptIdError,
} from '../src/script-store.ts'

test('parseScriptHeader reads # // -- prefixes and both colon widths', () => {
  const hash = [
    '#!/usr/bin/env python3',
    '# 目的: 压测并发写',
    '# 用法: python concurrency-stress.py [--rounds N]',
    '# 期望: 所有 writer 都以自己的提交落地',
    '# 覆盖: 单机 Windows',
    '',
    'print("hi")',
  ].join('\n')
  assert.deepEqual(parseScriptHeader(hash), {
    purpose: '压测并发写',
    usage: 'python concurrency-stress.py [--rounds N]',
    expectation: '所有 writer 都以自己的提交落地',
    coverage: '单机 Windows',
  })

  const slashes = '// 目的：构建 exe\n// 用法: node build.mjs\nconst x = 1\n'
  assert.deepEqual(parseScriptHeader(slashes), { purpose: '构建 exe', usage: 'node build.mjs' })

  const dashes = '-- 覆盖: 冒烟\n-- 目的: 清理缓存\nSELECT 1;\n'
  assert.deepEqual(parseScriptHeader(dashes), { purpose: '清理缓存', coverage: '冒烟' })
})

test('parseScriptHeader stops at the first code line; later lines never leak in', () => {
  const content = '# 目的: 早停\nconst code = "// 用法: 不是头字段"\n# 用法: 太晚了\n'
  assert.deepEqual(parseScriptHeader(content), { purpose: '早停' })
})

test('parseScriptHeader keeps the first occurrence of a duplicated field', () => {
  assert.deepEqual(parseScriptHeader('# 目的: 第一个\n# 目的: 第二个\n'), { purpose: '第一个' })
})

test('parseScriptHeader ignores field-shaped text outside comment prefixes', () => {
  assert.deepEqual(parseScriptHeader('目的: 不是注释\n'), {})
  assert.deepEqual(parseScriptHeader('# 不是字段注释\n'), {})
})

test('scriptIdError rejects separators and hostile ids, accepts plain ones', () => {
  for (const bad of ['', 'a/b', 'a\\b', 'a b', '.hidden', '-lead', 'a:b']) {
    assert.match(scriptIdError(bad) ?? '', /invalid script id/, `"${bad}" should be rejected`)
  }
  for (const good of ['hello', 'concurrency-stress', 'v1.2', 'build_exe']) {
    assert.equal(scriptIdError(good), undefined, `"${good}" should pass`)
  }
})

test('interpreter table matches the blueprint', () => {
  assert.deepEqual(interpretersFor('.mjs'), ['node'])
  assert.deepEqual(interpretersFor('.TS'), ['node'])
  assert.deepEqual(interpretersFor('.py'), process.platform === 'win32' ? ['python'] : ['python', 'python3'])
  assert.deepEqual(interpretersFor('.ps1'), ['pwsh', 'powershell'])
  assert.deepEqual(interpretersFor('.sh'), ['bash'])
  assert.deepEqual(interpretersFor('.cmd'), ['cmd'])
  assert.deepEqual(interpretersFor('.txt'), [])
})

test('runArgvFor shapes interpreter-specific argument vectors', () => {
  const file = 'C:\\x\\s.ps1'
  assert.deepEqual(runArgvFor('pwsh', file, ['--a']), ['-NoProfile', '-File', file, '--a'])
  assert.deepEqual(runArgvFor('powershell', file, []), ['-NoProfile', '-File', file])
  assert.deepEqual(runArgvFor('cmd', 's.bat', ['x']), ['/c', 's.bat', 'x'])
  assert.deepEqual(runArgvFor('node', 's.mjs', []), ['s.mjs'])
})
