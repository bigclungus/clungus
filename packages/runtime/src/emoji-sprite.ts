import { createHash, randomUUID } from 'node:crypto'
import { rename, rm, writeFile } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { Context } from '@temporalio/activity'

export const maxEmojiSpriteBytes = 8 * 1024 * 1024
const spriteName = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,80}\.png$/

export interface SaveEmojiSpriteRequest {
  pngBase64: string
  fileName?: string
}

export interface SaveEmojiSpriteResult {
  path: string
  fileName: string
  bytes: number
  sha256: string
}

function currentCancellationSignal(): AbortSignal | undefined {
  try { return Context.current().cancellationSignal } catch { return undefined }
}

export function emojiSpriteWorkspace(env: NodeJS.ProcessEnv = process.env) {
  return realpathSync(env.CLUNGUS_WORKSPACE || '/var/lib/clungus/workspace')
}

export async function saveEmojiSpriteFile(request: SaveEmojiSpriteRequest,
  workspace: string): Promise<SaveEmojiSpriteResult> {
  const fileName = request.fileName ?? 'emoji-sprite.png'
  if (!spriteName.test(fileName) || fileName.includes('..'))
    throw new Error('Use a simple PNG filename such as emoji-sprite.png.')
  if (typeof request.pngBase64 !== 'string' || !request.pngBase64.length ||
      request.pngBase64.length > maxEmojiSpriteBytes * 1.5 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(request.pngBase64))
    throw new Error('Provide PNG bytes encoded as base64.')
  const data = Buffer.from(request.pngBase64, 'base64')
  if (!data.byteLength || data.byteLength > maxEmojiSpriteBytes) throw new Error('Sprite sheet PNG is empty or too large.')
  if (data.byteLength < 8 || data.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a')
    throw new Error('Sprite sheet bytes are not a PNG image.')
  const root = realpathSync(workspace)
  const target = join(root, fileName)
  const temporary = join(root, `.${fileName}.${randomUUID()}.tmp`)
  try {
    await writeFile(temporary, data, { flag: 'wx', mode: 0o644 })
    currentCancellationSignal()?.throwIfAborted()
    await rename(temporary, target)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {})
    throw error
  }
  const sha256 = createHash('sha256').update(data).digest('hex')
  return { path: target, fileName, bytes: data.byteLength, sha256 }
}

export function emojiSpriteActivities(env: NodeJS.ProcessEnv = process.env) {
  return {
    saveEmojiSprite: (request: SaveEmojiSpriteRequest) => saveEmojiSpriteFile(request, emojiSpriteWorkspace(env)),
  }
}
