// Chunked upload of rin.exe to a GitHub release asset, resilient to
// mid-connection resets: each 8MB chunk is sent independently and retried.
// Uses direct IP + servername to bypass the local Steam++ hosts hijack.
//
// Usage: node upload-chunked.mjs <exePath> <releaseId> <assetName>
// env: GH_TOKEN
import { readFileSync, statSync } from 'node:fs'
import https from 'node:https'
import { basename } from 'node:path'

const [, , exePath, releaseId, assetName] = process.argv
const token = process.env.GH_TOKEN
const DIRECT_IP = '20.205.243.161'
const HOST = 'uploads.github.com'
const CHUNK = 8 * 1024 * 1024
const MAX_ATTEMPTS = 6

const size = statSync(exePath).size
const data = readFileSync(exePath)
console.log(`file: ${exePath} (${(size / 1024 / 1024).toFixed(1)} MB, ${Math.ceil(size / CHUNK)} chunks)`)

function request(method, path, { start, end, total } = {}, first = false) {
  return new Promise((resolve, reject) => {
    const body = data.subarray(start, end)
    const req = https.request({
      host: DIRECT_IP,
      servername: HOST,
      port: 443,
      method,
      path,
      headers: {
        Authorization: `token ${token}`,
        'User-Agent': 'rin-publisher',
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/octet-stream',
        'Content-Length': body.length,
        Host: HOST,
        ...(first
          ? { 'Content-Range': `bytes ${start}-${end - 1}/*` }
          : { 'Content-Range': `bytes ${start}-${end - 1}/${total}` }),
      },
      timeout: 120000,
    }, (res) => {
      let buf = ''
      res.on('data', (d) => { buf += d })
      res.on('end', () => {
        let json = null
        try { json = JSON.parse(buf) } catch { /* non-JSON */ }
        resolve({ status: res.statusCode, json, raw: buf })
      })
    })
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.on('error', reject)
    req.end(body)
  })
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)) }

let uploadUrl = null
let offset = 0
while (offset < size) {
  const end = Math.min(offset + CHUNK, size)
  let ok = false
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      let res
      if (offset === 0) {
        // First chunk: POST to create the asset, server returns 202 + upload_url
        const path = `/repos/Muanchen2/rin/releases/${releaseId}/assets?name=${encodeURIComponent(assetName)}&label=${encodeURIComponent('rin v0.1 single-file executable')}`
        res = await request('POST', path, { start: offset, end }, true)
        if (res.status === 202 && res.json && res.json.upload_url) {
          uploadUrl = new URL(res.json.upload_url)
          ok = true
        } else if (res.status === 201) {
          console.log('asset already exists / completed')
          ok = true
        } else {
          console.log(`  first chunk HTTP ${res.status}: ${res.raw.slice(0, 300)}`)
        }
      } else {
        const path = uploadUrl.pathname + uploadUrl.search
        res = await request('PUT', path, { start: offset, end, total: size }, false)
        if (res.status === 202 || res.status === 201 || res.status === 200) ok = true
        else console.log(`  chunk @${offset} HTTP ${res.status}: ${res.raw.slice(0, 200)}`)
      }
    } catch (e) {
      console.log(`  chunk @${offset} attempt ${attempt} failed: ${e.message}`)
    }
    if (ok) break
    await sleep(2000 * attempt)
  }
  if (!ok) {
    console.error(`FAILED at offset ${offset} after ${MAX_ATTEMPTS} attempts`)
    process.exit(1)
  }
  console.log(`  chunk ${(offset / CHUNK).toFixed(0)}/${(size / CHUNK).toFixed(0)} done (${((offset + (end - offset)) / size * 100).toFixed(1)}%)`)
  offset = end
}

// Finish: final PUT with empty body signals completion (GitHub returns the asset)
if (uploadUrl) {
  const path = uploadUrl.pathname + uploadUrl.search
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const res = await request('PUT', path, { start: size, end: size, total: size }, false)
      if (res.status === 201 && res.json) {
        console.log(`\nUPLOAD COMPLETE`)
        console.log(`asset id: ${res.json.id}`)
        console.log(`size: ${(res.json.size / 1024 / 1024).toFixed(1)} MB`)
        console.log(`download: ${res.json.browser_download_url}`)
        process.exit(0)
      }
      console.log(`  finalize HTTP ${res.status}: ${res.raw.slice(0, 200)}`)
    } catch (e) {
      console.log(`  finalize attempt ${attempt} failed: ${e.message}`)
    }
    await sleep(2000)
  }
  console.error('FAILED to finalize upload')
  process.exit(1)
}
