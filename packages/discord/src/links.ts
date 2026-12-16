import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'

const linkPattern = /https?:\/\/[^\s<>"'`]+/gi
const maxLinks = 3
const maxPreviewChars = 700
const maxResponseBytes = 512 * 1024
const defaultTimeoutMs = 6_000
const requestTimeoutMs = 4_000

export interface UnfurlOptions {
  fetch?: typeof fetch
  resolveHost?: (hostname: string) => Promise<string[]>
  timeoutMs?: number
  signal?: AbortSignal
}

function trimLink(raw: string): string {
  let value = raw
  const count = (text: string, char: string) => [...text].filter(c => c === char).length
  for (;;) {
    const last = value.at(-1)
    if (!last) break
    if (/[.,;:!?'"`*>]/.test(last)) { value = value.slice(0, -1); continue }
    if (last === ')' && count(value, ')') > count(value, '(')) { value = value.slice(0, -1); continue }
    if (last === ']' && count(value, ']') > count(value, '[')) { value = value.slice(0, -1); continue }
    if (last === '}' && count(value, '}') > count(value, '{')) { value = value.slice(0, -1); continue }
    break
  }
  return value
}

export function extractLinks(content: string): string[] {
  const seen = new Set<string>()
  const links: string[] = []
  for (const match of content.matchAll(linkPattern)) {
    const raw = trimLink(match[0])
    let url: URL
    try { url = new URL(raw) } catch { continue }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) continue
    if (seen.has(url.href)) continue
    seen.add(url.href)
    links.push(raw)
  }
  return links
}

function privateAddress(address: string): boolean {
  const family = isIP(address)
  if (family === 4) {
    const parts = address.split('.').map(Number)
    if (parts.length !== 4 || parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return true
    const [a, b, c] = parts
    return a === 0 || a === 10 || a === 127 ||
      (a === 100 && b! >= 64 && b! <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b! >= 16 && b! <= 31) ||
      (a === 192 && b === 0 && (c === 0 || c === 2)) ||
      (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
      (a === 203 && b === 0 && c === 113) ||
      a >= 224
  }
  if (family === 6) {
    const lower = address.toLowerCase()
    if (lower === '::' || lower === '::1') return true
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower)
    if (mapped) return privateAddress(mapped[1]!)
    const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower)
    if (mappedHex) {
      const high = parseInt(mappedHex[1]!, 16)
      const low = parseInt(mappedHex[2]!, 16)
      return privateAddress(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`)
    }
    const first = parseInt(lower.split(':')[0] || '0', 16)
    return (first & 0xfc00) === 0xfc00 || (first & 0xffc0) === 0xfe80 ||
      (first & 0xff00) === 0xff00 || lower.startsWith('2001:db8:')
  }
  return true
}

async function validateUrl(input: URL, resolveHost: (hostname: string) => Promise<string[]>): Promise<URL> {
  if (!['http:', 'https:'].includes(input.protocol) || input.username || input.password)
    throw new Error('Not a public web address.')
  const host = input.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') ||
      host.endsWith('.internal') || host.endsWith('.lan'))
    throw new Error('Not a public web address.')
  if (isIP(host)) {
    if (privateAddress(host)) throw new Error('Private network address.')
    return input
  }
  const addresses = await resolveHost(host)
  if (!addresses.length || addresses.some(privateAddress)) throw new Error('Private network address.')
  return input
}

async function readLimited(response: Response, limit: number): Promise<string> {
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (!value?.byteLength) continue
    const remaining = limit - total
    if (remaining <= 0) { await reader.cancel().catch(() => {}); break }
    const piece = value.byteLength > remaining ? value.subarray(0, remaining) : value
    chunks.push(piece)
    total += piece.byteLength
    if (total >= limit) { await reader.cancel().catch(() => {}); break }
  }
  return Buffer.concat(chunks).toString('utf8')
}

interface RequestOptions {
  fetch: typeof fetch
  resolveHost: (hostname: string) => Promise<string[]>
  signal: AbortSignal
  headers?: Record<string, string>
}

async function request(url: URL, options: RequestOptions): Promise<Response> {
  let current = await validateUrl(url, options.resolveHost)
  for (let hops = 0; hops <= 3; hops++) {
    const response = await options.fetch(current.href, {
      redirect: 'manual',
      signal: options.signal,
      headers: {
        'user-agent': 'clungus-link-preview/1.0',
        ...(options.headers ?? {}),
      },
    })
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      if (hops === 3) throw new Error('Too many redirects.')
      const location = response.headers.get('location')
      await response.body?.cancel().catch(() => {})
      if (!location) throw new Error('Missing redirect target.')
      current = await validateUrl(new URL(location, current), options.resolveHost)
      continue
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      throw new Error(`HTTP ${response.status}.`)
    }
    return response
  }
  throw new Error('Too many redirects.')
}

function collapseHtml(value: string): string {
  return value
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function decodeEntities(value: string): string {
  const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, entity: string) => {
    if (entity[0] === '#') {
      const code = entity[1]?.toLowerCase() === 'x' ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all
    }
    return named[entity.toLowerCase()] ?? all
  })
}

function cleanText(value: unknown, max: number): string {
  if (typeof value !== 'string') return ''
  const collapsed = value.replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim()
  if (collapsed.length <= max) return collapsed
  return collapsed.slice(0, max - 1).trimEnd() + '…'
}

interface HtmlMeta {
  title?: string
  description?: string
  siteName?: string
}

function htmlMeta(html: string): HtmlMeta {
  const meta: Record<string, string> = {}
  for (const tag of html.match(/<meta\b[^>]*>/gi) ?? []) {
    const attributes: Record<string, string> = {}
    for (const attr of tag.matchAll(/([a-zA-Z:_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)) {
      attributes[attr[1]!.toLowerCase()] = decodeEntities(attr[2] ?? attr[3] ?? attr[4] ?? '')
    }
    const key = (attributes.property ?? attributes.name ?? attributes.itemprop ?? '').toLowerCase()
    const content = attributes.content
    if (key && content && meta[key] === undefined) meta[key] = content
  }
  const titleTag = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1]
  const title = meta['og:title'] ?? meta['twitter:title'] ?? (titleTag ? collapseHtml(decodeEntities(titleTag)) : undefined)
  const description = meta['og:description'] ?? meta['twitter:description'] ?? meta.description
  return {
    ...(title && { title: collapseHtml(decodeEntities(title)) }),
    ...(description && { description: collapseHtml(decodeEntities(description)) }),
    ...(meta['og:site_name'] && { siteName: collapseHtml(decodeEntities(meta['og:site_name'])) }),
  }
}

function isTweetHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^www\./, '')
  return host === 'x.com' || host === 'twitter.com' || host === 'mobile.twitter.com' ||
    host === 'fxtwitter.com' || host === 'vxtwitter.com' || host === 'fixvx.com' || host === 'twitterx.com'
}

function tweetTarget(url: URL): { handle?: string; id: string } | undefined {
  if (!isTweetHost(url.hostname)) return undefined
  const match = /^\/(?:([A-Za-z0-9_]{1,15})\/)?status(?:es)?\/(\d+)(?:\/|$)/.exec(url.pathname)
  if (!match) return undefined
  return { ...(match[1] && match[1].toLowerCase() !== 'i' && { handle: match[1] }), id: match[2]! }
}

async function previewTweet(target: { handle?: string; id: string }, options: RequestOptions): Promise<string> {
  const path = target.handle ? `${target.handle}/status/${target.id}` : `status/${target.id}`
  const fx = await request(new URL(`https://api.fxtwitter.com/${path}`), {
    ...options, headers: { accept: 'application/json', ...(options.headers ?? {}) },
  })
  const payload = JSON.parse(await readLimited(fx, 256 * 1024)) as {
    code?: number
    tweet?: {
      text?: string
      author?: { name?: string; screen_name?: string }
      created_at?: string
    }
  }
  const tweet = payload.tweet
  if (payload.code === 200 && tweet) {
    const author = tweet.author?.name?.trim()
    const handle = tweet.author?.screen_name?.trim()
    const byline = [author, handle ? `(@${handle})` : ''].filter(Boolean).join(' ')
    const body = cleanText(tweet.text, 560)
    if (byline || body) return `${byline || 'X post'}${byline ? ' on X' : ''}${body ? `: "${body}"` : ''}`
  }
  throw new Error('No tweet content.')
}

function isYouTubeHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^www\./, '').replace(/^m\./, '').replace(/^music\./, '')
  return host === 'youtube.com' || host === 'youtu.be' || host === 'youtube-nocookie.com'
}

async function previewYouTube(url: URL, options: RequestOptions): Promise<string> {
  const endpoint = `https://www.youtube.com/oembed?url=${encodeURIComponent(url.href)}&format=json`
  const response = await request(new URL(endpoint), {
    ...options, headers: { accept: 'application/json', ...(options.headers ?? {}) },
  })
  const payload = JSON.parse(await readLimited(response, 64 * 1024)) as { title?: string; author_name?: string }
  const title = cleanText(payload.title, 400)
  const author = cleanText(payload.author_name, 160)
  if (!title) throw new Error('No video title.')
  return `YouTube: ${title}${author ? ` — ${author}` : ''}`
}

async function previewPage(url: URL, options: RequestOptions): Promise<string> {
  const response = await request(url, {
    ...options, headers: { accept: 'text/html,application/xhtml+xml', ...(options.headers ?? {}) },
  })
  const contentType = response.headers.get('content-type') ?? ''
  if (!/text\/html|application\/xhtml\+xml/i.test(contentType)) {
    await response.body?.cancel().catch(() => {})
    throw new Error('Not an HTML page.')
  }
  const meta = htmlMeta(await readLimited(response, maxResponseBytes))
  if (!meta.title && !meta.description) throw new Error('No page metadata.')
  const host = url.hostname.replace(/^www\./, '')
  const heading = meta.title ?? meta.siteName ?? host
  const source = meta.siteName && !heading.toLowerCase().includes(meta.siteName.toLowerCase()) ? `${meta.siteName}: ` : ''
  return cleanText(`${source}${heading}${meta.description ? ` — ${meta.description}` : ''}`, maxPreviewChars)
}

async function previewLink(raw: string, options: RequestOptions): Promise<string> {
  const url = new URL(raw)
  const tweet = tweetTarget(url)
  if (tweet) return cleanText(await previewTweet(tweet, options), maxPreviewChars)
  if (isYouTubeHost(url.hostname)) return cleanText(await previewYouTube(url, options), maxPreviewChars)
  return previewPage(url, options)
}

export async function unfurlContent(content: string, options: UnfurlOptions = {}): Promise<string> {
  const links = extractLinks(content).slice(0, maxLinks)
  if (!links.length) return content
  const timeoutMs = Math.min(options.timeoutMs ?? defaultTimeoutMs, requestTimeoutMs * 2)
  const timeout = AbortSignal.timeout(timeoutMs)
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
  const requestOptions: RequestOptions = {
    fetch: options.fetch ?? fetch,
    resolveHost: options.resolveHost ?? (async hostname => (await lookup(hostname, { all: true, verbatim: true })).map(entry => entry.address)),
    signal,
  }
  const previews = await Promise.all(links.map(async link => {
    try { return await previewLink(link, requestOptions) }
    catch { return undefined }
  }))
  const lines = previews.filter((preview): preview is string => !!preview)
  if (!lines.length) return content
  return `${content}\n${lines.map(preview => `[link preview: ${preview}]`).join('\n')}`
}
