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
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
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
  define: {
    __RIN_VERSION__: JSON.stringify(version),
    __RIN_GUIDE__: JSON.stringify(readFileSync(join(root, 'docs', 'AGENT-GUIDE.md'), 'utf8')),
  },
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

// [5] embed the portable git zip into the exe itself: the running exe reads
// the zip back from its own tail (see src/embedded-git.ts) and extracts it to
// the OS temp dir on first use — so the distribution is a SINGLE file.
// Prefer the official MinGit cached in .cache/ (~37 MB zip, no top-level
// dir), falling back to compressing a full Git for Windows install.
const gitSource = process.env.RIN_GIT_ROOT ?? 'D:\\Software\\Utilities\\git\\Git'
const gitZip = join(dist, 'git.zip')
if (!existsSync(gitZip)) {
  const cacheDir = join(root, '.cache')
  const mingit = existsSync(cacheDir)
    ? readdirSync(cacheDir).find(name => /^MinGit-.*-64-bit\.zip$/.test(name))
    : undefined
  if (mingit !== undefined) {
    console.log(`[5/5] using cached official MinGit (${mingit})…`)
    copyFileSync(join(cacheDir, mingit), gitZip)
  } else if (existsSync(join(gitSource, 'cmd', 'git.exe'))) {
    console.log(`[5/5] zipping portable git (${gitSource})…`)
    execFileSync('tar', ['-a', '-cf', gitZip, '-C', gitSource, '.'], { stdio: 'inherit' })
  } else {
    console.warn('[5/5] WARNING: no git source found (set RIN_GIT_ROOT); exe will rely on git on PATH')
  }
}
// [6] the distribution folder holds the ONE authoritative rin.exe — the
// project root never gets a copy, so PATH stays unambiguous.
const distDir = join(root, 'rin-dist')
mkdirSync(distDir, { recursive: true })
const finalExe = join(distDir, 'rin.exe')
if (existsSync(gitZip)) {
  console.log('[5/5] appending embedded git to rin.exe…')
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
