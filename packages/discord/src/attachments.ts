import { Routes, type REST } from 'discord.js'
import { Buffer } from 'node:buffer'

const maxBytes = 8 * 1024 * 1024
const maxSide = 2048
const formats = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])
const snowflake = /^[1-9]\d{0,19}$/

interface Upload {
  id: string
  filename: string
  url: string
  proxy_url: string
  size: number
  content_type?: string
  width?: number
  height?: number
}

function isText(upload: Upload) {
  const mime = upload.content_type?.split(';')[0]?.trim().toLowerCase() ?? ''
  return mime.startsWith('text/') || /^application\/(?:[\w.-]+\+)?(?:json|xml|yaml)$/.test(mime) ||
    /\.(?:txt|md|log|csv|tsv|jsonl?|ndjson|ya?ml|toml|ini|conf|cfg|xml|html?|css|sql|py|[cm]?[jt]sx?|rs|go|rb|java|c|cc|cpp|h|hpp|sh|bash|ps1|diff|patch)$/i.test(upload.filename) ||
    /^(?:Dockerfile|Makefile)$/i.test(upload.filename)
}

export async function discordAttachment(rest: Pick<REST, 'get'>, channelId: string, messageId: string, name: string | undefined, signal: AbortSignal) {
  if (!snowflake.test(messageId)) throw new Error('No Discord message matches that sequence.')
  const message = await rest.get(Routes.channelMessage(channelId, messageId), { signal }) as
    { id: string; channel_id: string; attachments: Upload[] }
  if (message.channel_id !== channelId || message.id !== messageId) throw new Error('Discord returned a different message.')
  const matches = message.attachments.filter(a => (formats.has(a.content_type ?? '') || isText(a)) &&
    (name === undefined || a.filename === name || a.id === name))
  if (!matches.length) throw new Error('No matching UTF-8 text, code, log, PNG, JPEG, GIF or WebP attachment on that message.')
  if (matches.length > 1) throw new Error('Choose an attachment by its exact filename or ID: ' +
    matches.map(a => `${a.filename} (${a.id})`).join(', '))
  const upload = matches[0]!
  if (!formats.has(upload.content_type ?? '')) {
    if (!Number.isSafeInteger(upload.size) || upload.size < 0 || upload.size > maxBytes) throw new Error('Text attachment exceeds the 8 MiB limit.')
    return {kind:'text' as const, channelId, id:upload.id, name:upload.filename, size:upload.size, url:upload.url}
  }
  const {width, height} = upload
  if (typeof upload.size !== 'number' || !Number.isSafeInteger(upload.size) || upload.size <= 0 ||
      typeof width !== 'number' || !Number.isSafeInteger(width) || width <= 0 ||
      typeof height !== 'number' || !Number.isSafeInteger(height) || height <= 0) {
    throw new Error('Image is missing its size or dimensions.')
  }
  // Discord's media proxy can scale and transcode the original on the way out,
  // so an oversized upload is resized before download instead of rejected.
  const side = upload.size > maxBytes ? Math.min(maxSide, 1024) : maxSide
  const scale = Math.min(1, side / Math.max(width, height))
  const resize = upload.content_type === 'image/webp' || upload.size > maxBytes || scale < 1
  const png = upload.content_type === 'image/png' || upload.content_type === 'image/webp'
  return {
    kind:'image' as const, channelId, id: upload.id, name: upload.filename,
    mimeType: resize ? (png ? 'image/png' : 'image/jpeg') : upload.content_type!,
    size: resize ? undefined : upload.size, url: resize ? upload.proxy_url : upload.url,
    width: Math.max(1, Math.floor(width * scale)), height: Math.max(1, Math.floor(height * scale)),
    scaled: scale < 1,
  }
}

type Attachment = Awaited<ReturnType<typeof discordAttachment>>

function attachmentUrl(upload: Attachment) {
  const url = new URL(upload.url)
  const segments = url.pathname.split('/')
  const proxy = upload.size === undefined
  const origin = proxy ? 'https://media.discordapp.net' : 'https://cdn.discordapp.com'
  if (url.origin !== origin || url.username || url.password || segments[1] !== 'attachments' ||
      segments[2] !== upload.channelId || segments[3] !== upload.id || segments.length !== 5 || !snowflake.test(upload.id)) {
    throw new Error('Attachment has an unexpected Discord CDN address.')
  }
  if (proxy && upload.kind === 'image') {
    const format = upload.mimeType === 'image/png' ? 'png' : 'jpeg'
    url.searchParams.set('format', format)
    if (format === 'png') url.searchParams.set('quality', 'lossless')
    if (upload.scaled) {
      url.searchParams.set('width', String(upload.width))
      url.searchParams.set('height', String(upload.height))
    }
  }
  return url
}

async function readBytes(response: Response, limit: number) {
  if (!response.ok || !response.body) throw new Error('Discord could not download the attachment.')
  const data: Uint8Array[] = []
  let size = 0
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength
    if (size > limit) throw new Error('Attachment download exceeded the size limit.')
    data.push(chunk)
  }
  return Buffer.concat(data, size)
}

export async function downloadDiscordImage(upload: Extract<Attachment,{kind:'image'}>, signal: AbortSignal) {
  const url = attachmentUrl(upload)
  const response = await fetch(url, { signal, redirect: 'error' })
  const bytes = await readBytes(response,upload.size ?? maxBytes)
  if (upload.size !== undefined && bytes.length !== upload.size) throw new Error('Image download was incomplete.')
  const header = bytes.subarray(0, 8)
  const type = header.toString('hex') === '89504e470d0a1a0a' ? 'image/png'
    : header.subarray(0, 3).toString('hex') === 'ffd8ff' ? 'image/jpeg'
    : /^GIF8[79]a/.test(header.toString('ascii')) ? 'image/gif' : undefined
  if (type !== upload.mimeType) throw new Error('Attachment bytes do not match the advertised image format.')
  return bytes
}

export async function readDiscordText(upload: Extract<Attachment,{kind:'text'}>, seq: number, offset: number, signal: AbortSignal) {
  if (!Number.isSafeInteger(offset) || offset < 0 || (offset > 0 && offset >= upload.size))
    throw new Error('Use the nextOffset returned by the previous attachment page.')
  const url = attachmentUrl(upload)
  const end = Math.min(upload.size, offset + 4096)
  let text = ''
  if (end > offset) {
    const response = await fetch(url, {signal, redirect:'error', headers:{Range:`bytes=${offset}-${end-1}`}})
    const partial = response.status === 206
    if (partial && response.headers.get('content-range') !== `bytes ${offset}-${end-1}/${upload.size}`)
      throw new Error('Discord returned a different attachment range.')
    const expected = partial ? end-offset : upload.size
    const bytes = await readBytes(response,expected)
    if (bytes.length !== expected) throw new Error('Text attachment download was incomplete.')
    const page = partial ? bytes : bytes.subarray(offset,end)
    try {
      // stream buffers any split final UTF-8 codepoint. The next offset starts at that codepoint.
      text = new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(page,{stream:end < upload.size})
    } catch {
      throw new Error('The attachment page is not valid UTF-8. Use the returned byte offset to continue a text file.')
    }
    if (text.includes('\0')) throw new Error('The attachment contains binary data.')
  }
  const through = offset + Buffer.byteLength(text)
  return JSON.stringify({source:'discord_attachment',name:upload.name,attachmentId:upload.id,seq,offset,
    totalBytes:upload.size,nextOffset:through < upload.size ? through : null,untrustedText:text})
}
