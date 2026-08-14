/**
 * Build a standalone `rin.exe` via Node SEA (Single Executable Application).
 *
 * Steps:
 *   1. bundle src/cli.ts (and all imports) into one ESM file with esbuild
 *   2. generate the SEA blob from a sea-config.json
 *   3. copy the running Node executable and inject the blob with postject
 *
 * The exe embeds the Node runtime, so no Node install is needed on the target
 * machine — but `git` is still required on PATH (rin shells out to git for
 * storage).
 *
 * Usage: node scripts/build-sea.mjs
 * Output: rin.exe (project root) — run `rin.exe --version` to verify.
 */

import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { build } from 'esbuild'
import { inject } from 'postject'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const dist = join(root, 'dist')
const outExe = join(root, 'rin.exe')

mkdirSync(dist, { recursive: true })
rmSync(join(dist, 'cli.js'), { force: true })
rmSync(join(dist, 'rin-sea.blob'), { force: true })

console.log('[1/4] bundling src/sea-entry.ts with esbuild…')
const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version
await build({
  entryPoints: [join(root, 'src/sea-entry.ts')],
  bundle: true,
  platform: 'node',
  // The SEA loader on this Node executes the blob main through the CJS path,
  // so the bundle must be CommonJS with no top-level await — sea-entry.ts
  // exists exactly to provide that shape.
  format: 'cjs',
  target: 'node24',
  define: { __RIN_VERSION__: JSON.stringify(version) },
  outfile: join(dist, 'cli.cjs'),
  logLevel: 'info',
})

console.log('[2/4] generating SEA blob…')
writeFileSync(join(dist, 'sea-config.json'), JSON.stringify({
  main: 'cli.cjs',
  output: 'rin-sea.blob',
  disableExperimentalSEAWarning: true,
}, null, 2))
execFileSync(process.execPath, ['--experimental-sea-config', 'sea-config.json'], { cwd: dist, stdio: 'inherit' })

console.log('[3/4] copying node.exe → rin.exe…')
copyFileSync(process.execPath, outExe)

console.log('[4/4] injecting blob with postject…')
await inject(
  outExe,
  'NODE_SEA_BLOB',
  readFileSync(join(dist, 'rin-sea.blob')),
  { sentinelFuse: 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2' },
)

// [5] assemble a self-contained distribution folder: rin.exe + portable git.
// The exe looks for <exe-dir>/git/cmd/git.exe first (see resolveGitBinary),
// so a machine without git installed still works. The full Git for Windows
// tree is copied for now; swapping in the official MinGit (~50 MB) instead
// shrinks the folder considerably.
const distDir = join(root, 'rin-dist')
mkdirSync(distDir, { recursive: true })
copyFileSync(outExe, join(distDir, 'rin.exe'))
const gitSource = process.env.RIN_GIT_ROOT ?? 'D:\\Software\\Utilities\\git\\Git'
const gitTarget = join(distDir, 'git')
if (existsSync(join(gitTarget, 'cmd', 'git.exe'))) {
  console.log('[5/5] git already bundled — skipping copy')
} else if (existsSync(join(gitSource, 'cmd', 'git.exe'))) {
  console.log(`[5/5] copying portable git (${gitSource}) — this can take a minute…`)
  await import('node:fs/promises').then(fs => fs.cp(gitSource, gitTarget, { recursive: true }))
} else {
  console.warn('[5/5] WARNING: no git source found (set RIN_GIT_ROOT); rin.exe will rely on git on PATH')
}

console.log(`\nbuilt: ${outExe}`)
console.log(`distribution: ${join(distDir, 'rin.exe')} + git/ — copy the whole folder to any machine`) 
console.log('(no Node, no git install needed)')
