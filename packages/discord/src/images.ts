import { Routes, type REST } from 'discord.js'
import { Buffer } from 'node:buffer'

const maxBytes = 8 * 1024 * 1024
const formats = new Set(['image/png', 'image/jpeg', 'image/gif'])
const snowflake = /^[1-9]\d{0,19}$/

interface Upload {
  id: string
  filename: string
  url: string
  size: number
  content_type?: string
  width?: number
  height?: number
}

export async function discordImage(rest: Pick<REST, 'get'>, channelId: string, messageId: string, name: string | undefined, signal: AbortSignal) {
  if (!snowflake.test(messageId)) throw new Error('No Discord message matches that sequence.')
  const message = await rest.get(Routes.channelMessage(channelId, messageId), { signal }) as
    { id: string; channel_id: string; attachments: Upload[] }
  if (message.channel_id !== channelId || message.id !== messageId) throw new Error('Discord returned a different message.')
  const matches = message.attachments.filter(a => formats.has(a.content_type ?? '') &&
    (name === undefined || a.filename === name || a.id === name))
  if (!matches.length) throw new Error('No matching PNG, JPEG or GIF attachment on that message.')
  if (matches.length > 1) throw new Error('Choose an attachment by its exact filename or ID: ' +
    matches.map(a => `${a.filename} (${a.id})`).join(', '))
  const image = matches[0]!
  if (!(image.size > 0 && image.size <= maxBytes) || !image.width || !image.height || image.width * image.height > 32_000_000) {
    throw new Error('Image exceeds the limit of 8 MiB or 32 megapixels.')
  }
  return { id: image.id, name: image.filename, mimeType: image.content_type!, size: image.size, url: image.url }
}

export async function downloadDiscordImage(upload: Awaited<ReturnType<typeof discordImage>>, signal: AbortSignal) {
  const url = new URL(upload.url)
  const segments = url.pathname.split('/')
  if (url.origin !== 'https://cdn.discordapp.com' || url.username || url.password || segments[1] !== 'attachments' ||
      segments[3] !== upload.id || segments.length !== 5 || !snowflake.test(upload.id)) {
    throw new Error('Attachment has an unexpected Discord CDN address.')
  }
  const response = await fetch(url, { signal, redirect: 'error' })
  if (!response.ok || !response.body) throw new Error('Discord could not download the attachment.')
  const data: Uint8Array[] = []
  let size = 0
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength
    if (size > upload.size) throw new Error('Image download exceeded the advertised size.')
    data.push(chunk)
  }
  if (size !== upload.size) throw new Error('Image download was incomplete.')
  const bytes = Buffer.concat(data, size)
  const header = bytes.subarray(0, 8)
  const type = header.toString('hex') === '89504e470d0a1a0a' ? 'image/png'
    : header.subarray(0, 3).toString('hex') === 'ffd8ff' ? 'image/jpeg'
    : /^GIF8[79]a/.test(header.toString('ascii')) ? 'image/gif' : undefined
  if (type !== upload.mimeType) throw new Error('Attachment bytes do not match the advertised image format.')
  return bytes
}
