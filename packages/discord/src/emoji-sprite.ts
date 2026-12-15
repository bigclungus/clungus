import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@temporalio/activity'
import { REST, Routes } from 'discord.js'
import { Resvg } from '@resvg/resvg-js'
import { silkscreenTtfBase64 } from './silkscreen-font.js'

export const emojiSpriteGuildId = '1008814210144292894'
export const emojiSpriteMaxBytes = 1_400_000
const snowflake = /^[1-9][0-9]{0,19}$/
const maxEmojiBytes = 512 * 1024

export type SpriteImageMime = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'

export interface GuildEmoji {
  id: string
  name: string
  animated?: boolean
  available?: boolean
}

export interface SpriteImage {
  mimeType: SpriteImageMime
  data: Buffer
}

export interface EmojiSpriteItem {
  name: string
  image?: SpriteImage
}

export interface EmojiSpriteRequest {
  guildId?: string
}

export interface EmojiSpriteRenderResult {
  guildId: string
  count: number
  missing: number
  missingNames: string[]
  width: number
  height: number
  bytes: number
  pngBase64: string
}

const cellWidth = 200
const cellHeight = 140
const headerHeight = 46
const emojiSize = 72
const labelChars = 13
const maxColumns = 20
const maxSide = 8192
const maxPixels = 16_000_000

export function escapeXml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;')
}

export function sanitizeEmojiName(name: string): string {
  const cleaned = name.normalize('NFKC').replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/[^\x20-\x7e]+/g, '?').replace(/\s+/g, ' ').trim()
  return cleaned.slice(0, 256) || 'unnamed'
}

export function wrapEmojiName(name: string, width = labelChars, lines = 2): string[] {
  const clean = sanitizeEmojiName(name)
  if (clean.length <= width) return [clean]
  if (lines <= 1) return [clean.slice(0, Math.max(1, width - 3)) + '...']
  const rows: string[] = []
  for (let line = 0; line < lines; line++) {
    const start = line * width
    if (line === lines - 1 && clean.length > lines * width) {
      rows.push(clean.slice(start, start + Math.max(1, width - 3)) + '...')
      break
    }
    rows.push(clean.slice(start, start + width))
  }
  return rows.filter(row => row.length > 0)
}

export function sniffImageMime(data: Buffer): SpriteImageMime | undefined {
  if (data.byteLength >= 8 && data.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return 'image/png'
  if (data.byteLength >= 3 && data.subarray(0, 3).toString('hex') === 'ffd8ff') return 'image/jpeg'
  if (data.byteLength >= 6 && /^GIF8[79]a/.test(data.subarray(0, 6).toString('latin1'))) return 'image/gif'
  if (data.byteLength >= 12 && data.subarray(0, 4).toString('latin1') === 'RIFF' &&
      data.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp'
  return undefined
}

export function buildEmojiSpriteSvg(items: EmojiSpriteItem[], options: { columns?: number } = {}) {
  if (!items.length) throw new Error('No emojis were available to draw.')
  const sorted = [...items].sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()))
  const suggested = Math.ceil(Math.sqrt(sorted.length * cellHeight / cellWidth))
  const columns = Math.max(1, Math.min(maxColumns, options.columns ?? suggested))
  const rows = Math.ceil(sorted.length / columns)
  const width = columns * cellWidth
  const height = headerHeight + rows * cellHeight
  if (width > maxSide || height > maxSide || width * height > maxPixels)
    throw new Error(`Sprite sheet would be ${width}x${height}, beyond the safe render limit.`)

  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    `<rect width="${width}" height="${height}" fill="#313338"/>`,
    `<text x="16" y="31" font-family="Silkscreen" font-size="22" fill="#f2f3f5">Custom emojis: ${sorted.length}</text>`,
  ]
  sorted.forEach((item, index) => {
    const column = index % columns
    const row = Math.floor(index / columns)
    const x = column * cellWidth
    const y = headerHeight + row * cellHeight
    const innerX = x + 4
    const innerY = y + 4
    parts.push(`<rect x="${innerX}" y="${innerY}" width="${cellWidth - 8}" height="${cellHeight - 8}" rx="12" fill="#2b2d31" stroke="#3f4147"/>`)
    const imageX = x + Math.round((cellWidth - emojiSize) / 2)
    const imageY = y + 10
    if (item.image) {
      const href = `data:${item.image.mimeType};base64,${item.image.data.toString('base64')}`
      parts.push(`<image x="${imageX}" y="${imageY}" width="${emojiSize}" height="${emojiSize}" preserveAspectRatio="xMidYMid meet" href="${href}"/>`)
    } else {
      parts.push(`<rect x="${imageX}" y="${imageY}" width="${emojiSize}" height="${emojiSize}" rx="10" fill="#1e1f22" stroke="#4e5058" stroke-dasharray="6 5"/>`)
      parts.push(`<text x="${x + cellWidth / 2}" y="${imageY + 47}" text-anchor="middle" font-family="Silkscreen" font-size="30" fill="#949ba4">?</text>`)
    }
    const lines = wrapEmojiName(item.name)
    const firstBaseline = lines.length === 1 ? y + 112 : y + 104
    lines.forEach((line, lineIndex) => {
      parts.push(`<text x="${x + cellWidth / 2}" y="${firstBaseline + lineIndex * 17}" text-anchor="middle" font-family="Silkscreen" font-size="16" fill="#dbdee1">${escapeXml(line)}</text>`)
    })
  })
  parts.push('</svg>')
  return { svg: parts.join(''), width, height, columns, rows, count: sorted.length }
}

export async function fetchGuildEmojis(rest: Pick<REST, 'get'>, guildId: string, signal: AbortSignal): Promise<GuildEmoji[]> {
  if (!snowflake.test(guildId)) throw new Error('Supply a numeric Discord guild ID.')
  const response = await rest.get(Routes.guildEmojis(guildId), { signal })
  if (!Array.isArray(response)) throw new Error('Discord returned an unexpected guild emoji list.')
  const emojis: GuildEmoji[] = []
  const seen = new Set<string>()
  for (const raw of response as unknown[]) {
    if (!raw || typeof raw !== 'object') throw new Error('Discord returned an invalid guild emoji entry.')
    const entry = raw as { id?: unknown; name?: unknown; animated?: unknown; available?: unknown }
    if (typeof entry.id !== 'string' || !snowflake.test(entry.id) || typeof entry.name !== 'string' || !entry.name.trim())
      throw new Error('Discord returned a guild emoji without a valid id or name.')
    if (seen.has(entry.id)) continue
    seen.add(entry.id)
    emojis.push({ id: entry.id, name: entry.name.trim(), animated: entry.animated === true, available: entry.available !== false })
  }
  return emojis.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()))
}

export function emojiImageUrls(emoji: Pick<GuildEmoji, 'id' | 'animated'>): string[] {
  const base = `https://cdn.discordapp.com/emojis/${emoji.id}`
  const extensions = emoji.animated ? ['png', 'gif', 'webp', 'jpg'] : ['png', 'webp', 'gif', 'jpg']
  return extensions.map(extension => `${base}.${extension}?size=128`)
}

async function readLimited(response: Response, limit: number): Promise<Buffer> {
  if (!response.body) throw new Error('Image response had no body.')
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength
    if (size > limit) throw new Error('Emoji image exceeded the size limit.')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, size)
}

export async function downloadEmojiImage(emoji: GuildEmoji, options: {
  signal: AbortSignal
  fetchImpl?: typeof fetch
}): Promise<SpriteImage | undefined> {
  const fetchImpl = options.fetchImpl ?? fetch
  for (const url of emojiImageUrls(emoji)) {
    if (options.signal.aborted) options.signal.throwIfAborted()
    try {
      const response = await fetchImpl(url, {
        redirect: 'error',
        signal: AbortSignal.any([options.signal, AbortSignal.timeout(12_000)]),
      })
      if (!response.ok) {
        await response.body?.cancel().catch(() => {})
        continue
      }
      const data = await readLimited(response, maxEmojiBytes)
      const mimeType = sniffImageMime(data)
      if (mimeType) return { mimeType, data }
    } catch (error) {
      if (options.signal.aborted) throw error
    }
  }
  return undefined
}

export async function collectEmojiImages(emojis: GuildEmoji[], options: {
  signal: AbortSignal
  fetchImpl?: typeof fetch
  concurrency?: number
  onProgress?: (done: number, total: number) => void
}): Promise<{ items: EmojiSpriteItem[]; missingNames: string[] }> {
  const concurrency = Math.max(1, Math.min(12, options.concurrency ?? 6))
  const items: EmojiSpriteItem[] | undefined[] = new Array(emojis.length)
  const missingNames: string[] = []
  let cursor = 0, done = 0
  async function worker() {
    while (true) {
      const index = cursor++
      if (index >= emojis.length) return
      const emoji = emojis[index]!
      const image = emoji.available === false ? undefined : await downloadEmojiImage(emoji, options)
      items[index] = image ? { name: emoji.name, image } : { name: emoji.name }
      if (!image) missingNames.push(emoji.name)
      options.onProgress?.(++done, emojis.length)
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, emojis.length) }, () => worker()))
  return { items: items as EmojiSpriteItem[], missingNames: missingNames.sort() }
}

async function createTemporaryFont(): Promise<{ directory: string; file: string }> {
  const bases = [...new Set([process.env.RUNTIME_DIRECTORY, '/run/clungus-dashboard', tmpdir()].filter(Boolean) as string[])]
  let lastError: unknown
  for (const base of bases) {
    let directory: string | undefined
    try {
      directory = await mkdtemp(join(base, 'clungus-emoji-'))
      const file = join(directory, 'silkscreen.ttf')
      await writeFile(file, Buffer.from(silkscreenTtfBase64, 'base64'), { mode: 0o600 })
      return { directory, file }
    } catch (error) {
      lastError = error
      if (directory) await rm(directory, { recursive: true, force: true }).catch(() => {})
    }
  }
  throw new Error('Could not create a temporary font file: ' +
    (lastError instanceof Error ? lastError.message : 'unknown error'))
}

export async function rasterizeEmojiSprite(svg: string, options: { zoom?: number } = {}) {
  const { directory, file } = await createTemporaryFont()
  try {
    let rendered
    try {
      const source = new Resvg(svg, {
        font: { fontFiles: [file], loadSystemFonts: false, defaultFontFamily: 'Silkscreen' },
        ...(options.zoom !== undefined && options.zoom !== 1 && { fitTo: { mode: 'zoom' as const, value: options.zoom } }),
      })
      if (source.width > maxSide || source.height > maxSide)
        throw new Error('Sprite sheet dimensions exceed the render limit.')
      rendered = source.render()
    } catch (error) {
      throw new Error('Could not render the emoji sprite sheet: ' +
        (error instanceof Error ? error.message : 'unknown rendering error'))
    }
    if (rendered.width < 1 || rendered.height < 1) throw new Error('Rendered sprite sheet is empty.')
    const png = rendered.asPng()
    if (png.byteLength < 8 || png.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a')
      throw new Error('Rendered sprite sheet is not a PNG image.')
    return { png, width: rendered.width, height: rendered.height }
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(() => {})
  }
}

export async function renderGuildEmojiSprite(token: string, request: EmojiSpriteRequest = {},
  hooks: { signal: AbortSignal; heartbeat?: () => void; baseUrl?: string } = { signal: new AbortController().signal }) {
  if (!token) throw new Error('Discord bot token is unavailable for emoji fetching.')
  const guildId = request.guildId ?? process.env.CLUNGUS_EMOJI_GUILD_ID ?? emojiSpriteGuildId
  if (!snowflake.test(guildId)) throw new Error('Supply a numeric Discord guild ID.')
  const rest = new REST({ version: '10', ...(hooks.baseUrl && { api: hooks.baseUrl }) }).setToken(token)
  const emojis = await fetchGuildEmojis(rest, guildId, hooks.signal)
  hooks.heartbeat?.()
  if (!emojis.length) throw new Error('The Discord server returned no custom emojis.')
  let lastProgress = 0
  const { items, missingNames } = await collectEmojiImages(emojis, {
    signal: hooks.signal, concurrency: 6,
    onProgress: done => {
      if (done - lastProgress >= 5 || done === emojis.length) {
        lastProgress = done
        hooks.heartbeat?.()
      }
    },
  })
  hooks.heartbeat?.()
  const sheet = buildEmojiSpriteSvg(items)
  let rendered = await rasterizeEmojiSprite(sheet.svg)
  for (const zoom of [0.85, 0.7, 0.55, 0.4]) {
    if (rendered.png.byteLength <= emojiSpriteMaxBytes) break
    rendered = await rasterizeEmojiSprite(sheet.svg, { zoom })
  }
  if (rendered.png.byteLength > emojiSpriteMaxBytes)
    throw new Error(`Sprite sheet PNG is ${rendered.png.byteLength} bytes, over the ${emojiSpriteMaxBytes}-byte transfer limit.`)
  return {
    guildId,
    count: emojis.length,
    missing: missingNames.length,
    missingNames: missingNames.slice(0, 50),
    width: rendered.width,
    height: rendered.height,
    bytes: rendered.png.byteLength,
    pngBase64: rendered.png.toString('base64'),
  } satisfies EmojiSpriteRenderResult
}

export function renderEmojiSpriteActivity(token: string) {
  return async (request: EmojiSpriteRequest = {}): Promise<EmojiSpriteRenderResult> => {
    const ctx = Context.current()
    const beat = setInterval(() => ctx.heartbeat(), 5_000)
    const signal = AbortSignal.any([ctx.cancellationSignal, AbortSignal.timeout(150_000)])
    try {
      return await renderGuildEmojiSprite(token, request, {
        signal,
        heartbeat: () => ctx.heartbeat(),
      })
    } finally {
      clearInterval(beat)
    }
  }
}
