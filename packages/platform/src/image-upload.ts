import { readFileSync, realpathSync, statSync } from 'node:fs'
import path from 'node:path'
import { Resvg } from '@resvg/resvg-js'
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
  if (!mimeType) throw new Error('Choose an SVG, PNG, JPEG, GIF, WebP or WebM file.')
  const data = readFileSync(file)
  if (data.byteLength !== stat.size) throw new Error('Image file changed while it was being read.')
  validateImageBytes(mimeType, data)
  if (mimeType === 'image/svg+xml') {
    const png = rasterizeSvg(data)
    const pngName = name.replace(/\.svg$/i, '.png')
    if (!validImageName(pngName)) throw new Error('Choose an image filename without control characters.')
    return { name: pngName, mimeType: 'image/png', data: png }
  }
  return { name, mimeType, data }
}

export function rasterizeSvg(svg: Buffer): Buffer {
  let rendered
  try {
    const source = new Resvg(svg)
    const width = source.width, height = source.height
    if (!(width > 0 && height > 0)) throw new Error('SVG has no positive dimensions.')
    if (width > 8192 || height > 8192 || width * height > 16_777_216)
      throw new Error('SVG is too large to rasterize (max 8192 px per side and 16 megapixels).')
    rendered = source.render()
  } catch (error) {
    throw new Error('Could not render SVG to PNG: ' + (error instanceof Error ? error.message : 'unknown rendering error'))
  }
  const png = rendered.asPng()
  if (rendered.width < 1 || rendered.height < 1) throw new Error('Could not render SVG to a non-empty PNG.')
  validateImageBytes('image/png', png)
  return png
}
