export const MAX_IMAGE_UPLOAD_BYTES = 8 * 1024 * 1024

export type ImageMime = 'image/svg+xml' | 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' | 'video/webm'

const mimes: Record<string, ImageMime> = {
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.webm': 'video/webm',
}

export function imageMimeType(name: string): ImageMime | undefined {
  const extension = /\.[^.]+$/.exec(name.toLowerCase())?.[0]
  return extension ? mimes[extension] : undefined
}

export function validImageName(name: string): boolean {
  return typeof name === 'string' && name.length > 0 && name.length <= 200 &&
    !/[\\/\u0000-\u001f\u007f]/.test(name)
}

export function validateImageBytes(mimeType: ImageMime, data: Buffer): void {
  if (data.byteLength === 0) throw new Error('Image file is empty.')
  if (data.byteLength > MAX_IMAGE_UPLOAD_BYTES) {
    throw new Error(`Image file exceeds the ${MAX_IMAGE_UPLOAD_BYTES / (1024 * 1024)} MiB upload limit.`)
  }
  const head = data.subarray(0, 12)
  if (mimeType === 'image/png') {
    if (data.byteLength < 8 || head.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a')
      throw new Error('File content is not a PNG image.')
    let offset = 8;
    let sawHeader = false, sawImage = false, sawEnd = false;
    while (offset + 12 <= data.byteLength) {
      const length = data.readUInt32BE(offset);
      if (length > 0x7fffffff || offset + 12 + length > data.byteLength)
        throw new Error('PNG image has a truncated chunk.');
      const type = data.subarray(offset + 4, offset + 8).toString('latin1');
      if (!sawHeader && (type !== 'IHDR' || length !== 13))
        throw new Error('PNG image is missing a valid header.');
      if (type === 'IHDR') {
        const width = data.readUInt32BE(offset + 8);
        const height = data.readUInt32BE(offset + 12);
        if (!width || !height) throw new Error('PNG image has invalid dimensions.');
        sawHeader = true;
      }
      if (type === 'IDAT') sawImage = true;
      offset += 12 + length;
      if (type === 'IEND') {
        if (length !== 0 || offset !== data.byteLength) throw new Error('PNG image has trailing or invalid end data.');
        sawEnd = true;
        break;
      }
    }
    if (!sawHeader || !sawImage || !sawEnd) throw new Error('PNG image is incomplete.');
    return
  }
  if (mimeType === 'image/jpeg') {
    if (data.byteLength < 3 || head.subarray(0, 3).toString('hex') !== 'ffd8ff')
      throw new Error('File content is not a JPEG image.')
    return
  }
  if (mimeType === 'image/gif') {
    if (!/^GIF8[79]a/.test(head.toString('latin1')))
      throw new Error('File content is not a GIF image.')
    return
  }
  if (mimeType === 'image/webp') {
    if (data.byteLength < 12 || head.subarray(0, 4).toString('latin1') !== 'RIFF' ||
        head.subarray(8, 12).toString('latin1') !== 'WEBP')
      throw new Error('File content is not a WebP image.')
    return
  }
  if (mimeType === 'video/webm') {
    if (data.byteLength < 32 || head.subarray(0, 4).toString('hex') !== '1a45dfa3' ||
        !data.subarray(0, 64).includes(Buffer.from('webm')))
      throw new Error('File content is not a WebM video.')
    return
  }
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data).replace(/^\uFEFF/, '').trim()
  } catch {
    throw new Error('SVG file is not valid UTF-8 text.')
  }
  const document = text.replace(/^(?:\s|<\?xml[\s\S]*?\?>|<!--[\s\S]*?-->|<!DOCTYPE[^>]*>)+/i, '')
  if (!/^<svg(?:\s|>)/i.test(document) || !(/<\/svg>\s*$/i.test(document) || /^<svg[^>]*\/>\s*$/i.test(document)))
    throw new Error('File content is not an SVG document.')
}
