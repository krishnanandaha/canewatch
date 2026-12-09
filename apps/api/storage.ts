import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, mkdir, open, rename, statfs } from 'node:fs/promises'
import { resolve } from 'node:path'
import { Types } from 'mongoose'
import type { AssetRecord } from './db.js'

process.umask(0o077)
export const dataRoot = resolve(process.env.DATA_ROOT ?? '.data')
export const staging = resolve(dataRoot, 'staging')
export const assetRoot = resolve(dataRoot, 'assets')
export const modelManifest = resolve('workers/ai/models.json')

export async function initStorage() {
  await Promise.all([mkdir(staging, { recursive: true }), mkdir(assetRoot, { recursive: true })])
  if ((await statfs(dataRoot)).bavail === 0) throw new Error('No disk space available')
}

export function assetPath(key: string) {
  if (!/^[a-f0-9-]{36}\.(png|jpg|mp4)$/.test(key)) throw new Error('Invalid storage key')
  return resolve(assetRoot, key)
}

export async function classifyFile(path: string) {
  const file = await open(path, 'r')
  try {
    const signature = Buffer.alloc(16)
    const { bytesRead } = await file.read(signature, 0, signature.length, 0)
    if (bytesRead < 12) return null
    if (signature.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png'
    if (signature.subarray(0, 3).equals(Buffer.from([255, 216, 255]))) return 'image/jpeg'
    if (signature.toString('ascii', 4, 8) === 'ftyp' && signature.toString('ascii', 8, 12) !== 'qt  ') return 'video/mp4'
    return null
  } finally {
    await file.close()
  }
}
type MediaType = NonNullable<Awaited<ReturnType<typeof classifyFile>>>
export async function promote(path: string, mediaType: MediaType, jobId: Types.ObjectId, displayName: string, purpose: AssetRecord['purpose']) {
  const info = await lstat(path)
  if (!info.isFile() || !info.size) throw new Error('Missing or empty media')
  const digest = createHash('sha256')
  for await (const chunk of createReadStream(path)) digest.update(chunk)
  const extension = { 'image/png': 'png', 'image/jpeg': 'jpg', 'video/mp4': 'mp4' }[mediaType]
  const storageKey = randomUUID() + '.' + extension
  await rename(path, assetPath(storageKey))
  return {
    _id: new Types.ObjectId(), jobId, storageKey, displayName, mediaType, byteSize: info.size,
    sha256: digest.digest('hex'), purpose, state: 'ready', createdAt: new Date(),
  } satisfies AssetRecord
}
