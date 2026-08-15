// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Embedded portable-git extraction for the single-file `rin.exe`.
 *
 * The SEA build appends a zip of a portable git tree to the exe itself
 * (`rin.exe + [8-byte LE zip size] + [zip bytes]`). On first use this module
 * locates the zip at the end of the executable, extracts it to the OS temp
 * dir, and returns the bundled `cmd/git.exe` path. Subsequent runs hit the
 * cache and skip extraction entirely, so the single-file exe stays a single
 * file while still working on machines with no git installed.
 *
 * The zip reader is a minimal, dependency-free implementation (EOCD + central
 * directory + deflate via zlib) — enough for archives produced by libarchive
 * (`tar -a -cf out.zip` on Windows) like the git-for-windows tree.
 *
 * @module rin/embedded-git
 */

import { createHash } from 'node:crypto'
import { open, mkdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { inflateRawSync } from 'node:zlib'

const EOCD_SIG = 0x06054b50
const CEN_SIG = 0x02014b50
const LOC_SIG = 0x04034b50
/** Zip entries whose name contains a `..` segment are rejected. */
const TRAVERSAL = /(^|\/)\.\.(\/|$)/

interface ZipEntry {
  readonly name: string
  readonly method: number
  readonly offset: number
  readonly compressedSize: number
}

/** The temp dir where the embedded git is extracted, keyed by the exe. */
export function embeddedGitDir(exePath: string): string {
  const key = createHash('sha1').update(`${exePath.toLowerCase()}|${process.versions.node}`).digest('hex').slice(0, 12)
  return join(tmpdir(), `rin-git-${key}`)
}

/**
 * Ensure the embedded git (if any) is extracted, returning the path to its
 * `cmd/git.exe`, or undefined when the exe carries no embedded git.
 */
export async function extractEmbeddedGit(exePath: string): Promise<string | undefined> {
  const target = embeddedGitDir(exePath)
  const gitExe = join(target, 'cmd', 'git.exe')
  try {
    const info = await stat(gitExe)
    if (info.isFile()) return gitExe
  } catch {
    // not extracted yet
  }
  const zip = await readEmbeddedZip(exePath)
  if (zip === undefined) return undefined
  await extractZip(zip, target)
  return gitExe
}

/** Read the zip appended after the exe's own bytes, or undefined. */
async function readEmbeddedZip(exePath: string): Promise<Buffer | undefined> {
  const handle = await open(exePath, 'r')
  try {
    const info = await handle.stat()
    // The exe itself is ~90 MB; read only the tail to find the zip's EOCD.
    const tailStart = Math.max(0, info.size - 64 * 1024)
    const tail = Buffer.alloc(info.size - tailStart)
    await handle.read(tail, 0, tail.length, tailStart)
    const eocd = findEocd(tail, tailStart)
    if (eocd === undefined) return undefined
    // The zip spans [zipStart, eocdPos + EOCD record). cdOffset/cdSize in the
    // EOCD are relative to the zip's start; the content before the EOCD
    // record is cdOffset + cdSize (+ comment), and the zip's total length
    // adds the 22-byte EOCD record itself.
    const contentLength = eocd.cdOffset + eocd.cdSize + eocd.commentLength
    const zipLength = contentLength + 22
    const zipStart = eocd.posInTail - contentLength
    if (zipStart < 0 || zipLength <= 0) return undefined
    const zip = Buffer.alloc(zipLength)
    await handle.read(zip, 0, zipLength, zipStart)
    return zip
  } finally {
    await handle.close()
  }
}

interface EocdInfo {
  /** Absolute offset of the EOCD record in the file. */
  readonly posInTail: number
  readonly cdOffset: number
  readonly cdSize: number
  readonly commentLength: number
}

/** Find the end-of-central-directory record in a tail buffer. */
function findEocd(tail: Buffer, tailStart: number): EocdInfo | undefined {
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === EOCD_SIG) {
      return {
        posInTail: tailStart + i,
        cdOffset: tail.readUInt32LE(i + 16),
        cdSize: tail.readUInt32LE(i + 12),
        commentLength: tail.readUInt16LE(i + 20),
      }
    }
  }
  return undefined
}

/** Parse the central directory into entries. */
function readCentralEntries(zip: Buffer, cdOffset: number, cdSize: number): ZipEntry[] {
  const entries: ZipEntry[] = []
  let pos = cdOffset
  const end = cdOffset + cdSize
  while (pos + 46 <= end) {
    if (zip.readUInt32LE(pos) !== CEN_SIG) break
    const nameLen = zip.readUInt16LE(pos + 28)
    const extraLen = zip.readUInt16LE(pos + 30)
    const commentLen = zip.readUInt16LE(pos + 32)
    const method = zip.readUInt16LE(pos + 10)
    const compressedSize = zip.readUInt32LE(pos + 20)
    const offset = zip.readUInt32LE(pos + 42)
    const name = zip.toString('utf8', pos + 46, pos + 46 + nameLen)
    if (!TRAVERSAL.test(name)) {
      entries.push({ name, method, offset, compressedSize })
    }
    pos += 46 + nameLen + extraLen + commentLen
  }
  return entries
}

/** Extract one entry's data (stored or deflate). */
function extractEntry(zip: Buffer, entry: ZipEntry): Buffer {
  const local = entry.offset
  if (zip.readUInt32LE(local) !== LOC_SIG) throw new Error('embedded git: bad local header')
  const nameLen = zip.readUInt16LE(local + 26)
  const extraLen = zip.readUInt16LE(local + 28)
  const dataStart = local + 30 + nameLen + extraLen
  const data = zip.subarray(dataStart, dataStart + entry.compressedSize)
  if (entry.method === 0) return data
  if (entry.method === 8) return inflateRawSync(data)
  throw new Error(`embedded git: unsupported zip method ${entry.method}`)
}

/** Extract the zip into `target` atomically (via a partial dir + rename). */
async function extractZip(zip: Buffer, target: string): Promise<void> {
  const partial = join(tmpdir(), `rin-git-partial-${process.pid}-${Date.now()}`)
  await mkdir(partial, { recursive: true })
  try {
    const eocd = findEocd(zip, 0)
    if (eocd === undefined) throw new Error('embedded git: no end-of-central-directory')
    for (const entry of readCentralEntries(zip, eocd.cdOffset, eocd.cdSize)) {
      if (entry.name === '' || entry.name.endsWith('/')) continue
      const outPath = join(partial, entry.name)
      await mkdir(dirname(outPath), { recursive: true })
      await writeFile(outPath, extractEntry(zip, entry))
    }
    await mkdir(dirname(target), { recursive: true })
    await rm(target, { recursive: true, force: true })
    await rename(partial, target)
  } catch (error) {
    await rm(partial, { recursive: true, force: true }).catch(() => {})
    throw error
  }
}
