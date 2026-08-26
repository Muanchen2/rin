// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Build a standalone `rin.exe` via Node SEA (Single Executable Application).
 *
 * Steps:
 *   1. bundle src/cli.ts (and all imports) into one ESM file with esbuild
 *   2. generate the SEA blob from a sea-config.json
 *   3. copy the running Node executable and set the app icon (rcedit)
 *   4. inject the blob with postject
 *   5. append the embedded portable git zip
 *
 * Ordering matters: rcedit's native helper (rcedit-x64.exe) hangs forever on
 * files whose path contains non-ASCII characters AND on postject-modified PEs,
 * so the icon is applied to the pristine node.exe copy (with a pure-ASCII temp
 * path) BEFORE postject touches the file. postject preserves existing PE
 * resources, so the icon survives the injection.
 *
 * The exe embeds the Node runtime, so no Node install is needed on the target
 * machine — but `git` is still required on PATH (rin shells out to git for
 * storage).
 *
 * Usage: node scripts/build-sea.mjs
 * Output: rin-dist/rin.exe — run `rin-dist/rin.exe --version` to verify.
 */

import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomBytes } from 'node:crypto'

import { build } from 'esbuild'
import { inject } from 'postject'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const dist = join(root, 'dist')
// The pre-injection exe lives in dist/ — the project root never gets a copy,
// so PATH stays unambiguous (the ONE deliverable is rin-dist/rin.exe).
const outExe = join(dist, 'rin.exe')

mkdirSync(dist, { recursive: true })
rmSync(join(dist, 'cli.js'), { force: true })
rmSync(join(dist, 'rin-sea.blob'), { force: true })

console.log('[1/5] bundling src/sea-entry.ts with esbuild…')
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
  define: {
    __RIN_VERSION__: JSON.stringify(version),
    __RIN_GUIDE__: JSON.stringify(readFileSync(join(root, 'docs', 'AGENT-GUIDE.md'), 'utf8')),
  },
  outfile: join(dist, 'cli.cjs'),
  logLevel: 'info',
})

console.log('[2/5] generating SEA blob…')
writeFileSync(join(dist, 'sea-config.json'), JSON.stringify({
  main: 'cli.cjs',
  output: 'rin-sea.blob',
  disableExperimentalSEAWarning: true,
}, null, 2))
execFileSync(process.execPath, ['--experimental-sea-config', 'sea-config.json'], { cwd: dist, stdio: 'inherit' })

console.log('[3/5] copying node.exe → rin.exe…')
copyFileSync(process.execPath, outExe)

// [4] embed the application icon (assets/rin-icon.ico) BEFORE postject:
// rcedit's native helper (rcedit-x64.exe) hangs forever on postject-modified
// PEs, so the icon must go on the pristine node.exe copy. It also cannot load
// files whose path contains non-ASCII characters, so the exe and icon are
// copied to a pure-ASCII temp dir first, patched there, then copied back.
const iconPath = join(root, 'assets', 'rin-icon.ico')
if (existsSync(iconPath)) {
  console.log('[4/5] setting exe icon…')
  const { rcedit } = await import('rcedit')
  const asciiTmp = join(tmpdir(), `rin-icon-${randomBytes(6).toString('hex')}`)
  mkdirSync(asciiTmp, { recursive: true })
  const tmpExe = join(asciiTmp, 'rin.exe')
  const tmpIcon = join(asciiTmp, 'rin-icon.ico')
  try {
    copyFileSync(outExe, tmpExe)
    copyFileSync(iconPath, tmpIcon)
    await rcedit(tmpExe, { icon: tmpIcon })
    copyFileSync(tmpExe, outExe)
  } finally {
    rmSync(asciiTmp, { recursive: true, force: true })
  }
} else {
  console.warn('[4/5] no assets/rin-icon.ico found — keeping the default icon')
}

console.log('[5/5] injecting blob with postject…')
await inject(
  outExe,
  'NODE_SEA_BLOB',
  readFileSync(join(dist, 'rin-sea.blob')),
  { sentinelFuse: 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2' },
)

// [6] embed the portable git zip into the exe itself: the running exe reads
// the zip back from its own tail (see src/embedded-git.ts) and extracts it to
// the OS temp dir on first use — so the distribution is a SINGLE file.
// Prefer the official MinGit cached in .cache/ (~37 MB zip, no top-level
// dir), then a git-for-windows tree located via RIN_GIT_ROOT or PATH, and
// finally skip embedding (exe falls back to git on PATH).
function findGitRoot() {
  if (process.env.RIN_GIT_ROOT) return process.env.RIN_GIT_ROOT
  try {
    const gitExe = execFileSync('where', ['git'], { encoding: 'utf8' }).split(/\r?\n/)[0].trim()
    if (!gitExe) return undefined
    // ascend until we find a directory that contains cmd/git.exe (git-for-windows layout)
    let dir = dirname(gitExe)
    for (let i = 0; i < 6 && dir.length > 3; i++) {
      if (existsSync(join(dir, 'cmd', 'git.exe'))) return dir
      dir = dirname(dir)
    }
  } catch { /* no git on PATH */ }
  return undefined
}
const gitSource = findGitRoot()
const gitZip = join(dist, 'git.zip')
if (!existsSync(gitZip)) {
  const cacheDir = join(root, '.cache')
  const mingit = existsSync(cacheDir)
    ? readdirSync(cacheDir).find(name => /^MinGit-.*-64-bit\.zip$/.test(name))
    : undefined
  if (mingit !== undefined) {
    console.log(`[6/6] using cached official MinGit (${mingit})…`)
    copyFileSync(join(cacheDir, mingit), gitZip)
  } else if (gitSource && existsSync(join(gitSource, 'cmd', 'git.exe'))) {
    console.log(`[6/6] zipping portable git (${gitSource})…`)
    execFileSync('tar', ['-a', '-cf', gitZip, '-C', gitSource, '.'], { stdio: 'inherit' })
  } else {
    console.warn('[6/6] WARNING: no git source found (set RIN_GIT_ROOT); exe will rely on git on PATH')
  }
}
// [6] the distribution folder holds the ONE authoritative rin.exe — the
// project root never gets a copy, so PATH stays unambiguous.
const distDir = join(root, 'rin-dist')
mkdirSync(distDir, { recursive: true })
const finalExe = join(distDir, 'rin.exe')
if (existsSync(gitZip)) {
  console.log('[6/6] appending embedded git to rin.exe…')
  const exeBytes = readFileSync(outExe)
  const zipBytes = readFileSync(gitZip)
  const sizeBuf = Buffer.alloc(8)
  sizeBuf.writeBigUInt64LE(BigInt(zipBytes.length), 0)
  writeFileSync(finalExe, Buffer.concat([exeBytes, sizeBuf, zipBytes]))
  console.log(`      exe ${(exeBytes.length / 1024 / 1024).toFixed(0)} MB + embedded git ${(zipBytes.length / 1024 / 1024).toFixed(0)} MB`)
} else {
  copyFileSync(outExe, finalExe)
}

console.log(`\nbuilt: ${finalExe}`)
console.log('one file, no Node, no git install, no side folder')
console.log('(embedded git extracts to the OS temp dir on first run)')
