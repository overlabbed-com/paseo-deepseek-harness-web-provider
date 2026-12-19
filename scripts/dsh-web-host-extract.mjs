#!/usr/bin/env node
/**
 * Extract an Electron `app.asar` to a directory with no dependencies.
 *
 * WHY THIS EXISTS. Paseo's dsh-web provider boots `dsh web`, whose launcher shim
 * runs Electron as node (`ELECTRON_RUN_AS_NODE=1`). In that runtime the V8
 * pointer-compression cage caps the JS heap at 4192 MB and it cannot be raised:
 * `--max-old-space-size=8192` is silently clamped, and NODE_OPTIONS is refused
 * outright ("Node.js environment variables are disabled because this process is
 * invoked by other apps"). The shared host reached that ceiling on 2026-11-29 and
 * aborted (node::OOMErrorHandler -> abort), failing all 9 attached sessions at
 * once. Plain Node, which the harness already ships, honours the flag (12480 MB
 * at `--max-old-space-size=12288`).
 *
 * Plain Node has no asar support, so the archive has to exist as real files. The
 * structure is trivial and uncompressed:
 *
 *   0..3    uint32  4                       (size-pickle header)
 *   4..7    uint32  headerSize
 *   8..11   uint32  jsonSize + 4
 *   12..15  uint32  jsonSize
 *   16..    JSON    {files: {...}}           (padded to 8-byte alignment)
 *   base..  bytes   file payloads, at `offset` relative to base
 *
 * Usage: node dsh-web-host-extract.mjs <app.asar> <outDir>
 * Exits 0 with "extracted <n> files" on success, non-zero on any failure.
 */
import { createWriteStream, mkdirSync, openSync, readSync, closeSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const [, , asarPath, outDir] = process.argv
if (!asarPath || !outDir) {
  console.error('usage: dsh-web-host-extract.mjs <app.asar> <outDir>')
  process.exit(2)
}

const fd = openSync(asarPath, 'r')
const sizeBuf = Buffer.alloc(16)
readSync(fd, sizeBuf, 0, 16, 0)

const jsonSize = sizeBuf.readUInt32LE(12)
const jsonBuf = Buffer.alloc(jsonSize)
readSync(fd, jsonBuf, 0, jsonSize, 16)

let header
try {
  header = JSON.parse(jsonBuf.toString('utf8').replace(/\0+$/u, ''))
} catch (error) {
  console.error(`header is not JSON: ${String(error)}`)
  process.exit(1)
}

// Payload base is the self-describing `headerSize` at offset 4 plus its 8-byte
// size-pickle prefix. Do not derive it from jsonSize with a guessed alignment:
// this archive's header is 4-aligned, not 8-aligned, and assuming 8 shifted every
// file by four bytes (caught 2026-11-29: package.json lost its opening `{`).
const base = 8 + sizeBuf.readUInt32LE(4)

let fileCount = 0

/** Copy one file payload to disk. Directories have a `files` map and no offset. */
function emit(node, relative) {
  if (node === null || typeof node !== 'object') return
  if (node.files && typeof node.files === 'object') {
    mkdirSync(join(outDir, relative), { recursive: true })
    for (const [name, child] of Object.entries(node.files)) {
      emit(child, join(relative, name))
    }
    return
  }
  if (node.link !== undefined) return // symlink entry: the harness ships none we need
  const offset = Number(node.offset)
  const size = Number(node.size)
  if (!Number.isFinite(offset) || !Number.isFinite(size)) return
  // `unpacked: true` entries are ALSO carried in the archive payload (the packer
  // stores them twice: once in-tree for Electron's app.asar.unpacked loader, once
  // in the archive). Skipping them lost every native .node binding and the host
  // died with "No usable native binding found" (caught 2026-11-29).

  const target = join(outDir, relative)
  mkdirSync(dirname(target), { recursive: true })
  const chunk = Buffer.alloc(size)
  readSync(fd, chunk, 0, size, base + offset)
  // writeFileSync, not a stream: asar payloads are small enough that the
  // simpler path beats async bookkeeping here (largest is a few MB).
  writeFileSync(target, chunk)
  fileCount += 1
}

for (const [name, child] of Object.entries(header.files ?? {})) {
  emit(child, name)
}

closeSync(fd)
console.log(`extracted ${fileCount} files from ${asarPath} -> ${outDir}`)
