import { readFileSync, realpathSync, statSync } from 'node:fs'
import path from 'node:path'
import { MAX_IMAGE_UPLOAD_BYTES, imageMimeType, validateImageBytes, validImageName, type ImageMime } from '../../core/src/image-upload.js'

export interface WorkspaceImage {
  name: string
  mimeType: ImageMime
  data: Buffer
}

function inside(root: string, file: string): string {
  const rel = path.relative(root, file)
  if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel))
    throw new Error('Choose an image path inside the workspace.')
  return file
}

export function readWorkspaceImage(workspace: string, requested: unknown): WorkspaceImage {
  if (typeof requested !== 'string' || !requested.trim() || requested.length > 512 || requested.includes('\0'))
    throw new Error('Supply a workspace image path.')
  const root = realpathSync(workspace)
  const candidate = inside(root, path.resolve(root, requested))
  let file: string
  try {
    file = realpathSync(candidate)
  } catch {
    throw new Error('Workspace image file not found: ' + requested)
  }
  inside(root, file)
  const stat = statSync(file)
  if (!stat.isFile()) throw new Error('Choose a regular workspace image file.')
  if (stat.size === 0) throw new Error('Image file is empty.')
  if (stat.size > MAX_IMAGE_UPLOAD_BYTES)
    throw new Error(`Image file exceeds the ${MAX_IMAGE_UPLOAD_BYTES / (1024 * 1024)} MiB upload limit.`)
  const name = path.basename(file)
  if (!validImageName(name)) throw new Error('Choose an image filename without control characters.')
  const mimeType = imageMimeType(name)
  if (!mimeType) throw new Error('Choose an SVG, PNG, JPEG, GIF or WebP image file.')
  const data = readFileSync(file)
  if (data.byteLength !== stat.size) throw new Error('Image file changed while it was being read.')
  validateImageBytes(mimeType, data)
  return { name, mimeType, data }
}
