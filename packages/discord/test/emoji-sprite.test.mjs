import assert from 'node:assert/strict'
import test from 'node:test'
import { Resvg } from '@resvg/resvg-js'
import {
  buildEmojiSpriteSvg, collectEmojiImages, downloadEmojiImage, emojiImageUrls, escapeXml, fetchGuildEmojis,
  rasterizeEmojiSprite, sniffImageMime, wrapEmojiName,
} from '../../../dist/packages/discord/src/emoji-sprite.js'

const tinyPng = Buffer.from(new Resvg(
  '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><rect width="4" height="4" fill="#ff0000"/></svg>',
).render().asPng())
const gifBytes = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64')
const webpBytes = Buffer.from('UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEAAUAmJaQAA3AA/v89WAAAAA==', 'base64')

test('emoji names are sanitized, truncated and XML escaped', () => {
  assert.deepEqual(wrapEmojiName('pepe'), ['pepe'])
  assert.deepEqual(wrapEmojiName('abcdefghijklmnopqrstuvwxyz'), ['abcdefghijklm', 'nopqrstuvwxyz'])
  assert.deepEqual(wrapEmojiName('abcdefghijklmnopqrstuvwxyz0123456789'), ['abcdefghijklm', 'nopqrstuvw...'])
  assert.deepEqual(wrapEmojiName('a&b<c>"\''), ['a&b<c>"\''])
  assert.equal(escapeXml('a&b<c>"\''), 'a&amp;b&lt;c&gt;&quot;&apos;')
  assert.deepEqual(wrapEmojiName('line\nbreak\tname'), ['line break na', 'me'])
  assert.deepEqual(wrapEmojiName('ünïcode'), ['?n?code'])
  assert.deepEqual(wrapEmojiName('   '), ['unnamed'])
})

test('sprite layout draws cells, header, escaped names and missing placeholders', () => {
  const items = Array.from({ length: 7 }, (_, index) => index === 3
    ? { name: '<missing&one>' }
    : { name: index === 5 ? 'a_very_long_emoji_name_that_wraps' : `emoji_${index}`, image: { mimeType: 'image/png', data: tinyPng } })
  const sheet = buildEmojiSpriteSvg(items)
  assert.equal(sheet.count, 7)
  assert.equal(sheet.columns, 3)
  assert.equal(sheet.rows, 3)
  assert.equal(sheet.width, 600)
  assert.equal(sheet.height, 466)
  assert.match(sheet.svg, /Custom emojis: 7/)
  assert.match(sheet.svg, /&lt;missing&amp;one&gt;/)
  assert.match(sheet.svg, /a_very_long_e</)
  assert.match(sheet.svg, /moji_name_\.\.\./) 
  assert.match(sheet.svg, /data:image\/png;base64,/)
  assert.match(sheet.svg, />\?</)
  assert.throws(() => buildEmojiSpriteSvg([]), /No emojis/)
})

test('sprite rasterizer renders the embedded font without system fonts', async () => {
  const sheet = buildEmojiSpriteSvg([
    { name: 'grug', image: { mimeType: 'image/png', data: tinyPng } },
    { name: 'a_very_long_emoji_name_that_wraps', image: { mimeType: 'image/png', data: tinyPng } },
    { name: 'missing', },
  ])
  const rendered = await rasterizeEmojiSprite(sheet.svg)
  assert.equal(rendered.width, sheet.width)
  assert.equal(rendered.height, sheet.height)
  assert.equal(rendered.png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
  assert.ok(rendered.png.byteLength > 2500, 'labels should add rendered pixel data')
  const zoomed = await rasterizeEmojiSprite(sheet.svg, { zoom: 0.5 })
  assert.equal(zoomed.width, Math.round(sheet.width * 0.5))
})

test('image type sniffing covers png, jpeg, gif and webp', () => {
  assert.equal(sniffImageMime(tinyPng), 'image/png')
  assert.equal(sniffImageMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg')
  assert.equal(sniffImageMime(gifBytes), 'image/gif')
  assert.equal(sniffImageMime(webpBytes), 'image/webp')
  assert.equal(sniffImageMime(Buffer.from('not an image')), undefined)
})

test('guild emoji fetching validates the id, sorts names and keeps unavailable entries', async () => {
  const calls = []
  const rest = { async get(route, options) { calls.push({ route, options }); return [
    { id: '123456789012345678', name: 'Zeta', animated: false, available: true },
    { id: '223456789012345678', name: 'alpha', animated: true, available: false },
    { id: '123456789012345678', name: 'duplicate' },
  ] } }
  const signal = new AbortController().signal
  const list = await fetchGuildEmojis(rest, '1008814210144292894', signal)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].route, '/guilds/1008814210144292894/emojis')
  assert.deepEqual(list.map(emoji => [emoji.name, emoji.animated, emoji.available]), [
    ['alpha', true, false], ['Zeta', false, true],
  ])
  await assert.rejects(() => fetchGuildEmojis(rest, '../bad', signal), /numeric Discord guild ID/)
  await assert.rejects(() => fetchGuildEmojis({ async get() { return { items: [] } } }, '1008814210144292894', signal), /unexpected/)
  await assert.rejects(() => fetchGuildEmojis({ async get() { return [{ id: 'bad', name: 'x' }] } }, '1008814210144292894', signal), /valid id/)
})

test('emoji image download falls back through png, gif and webp candidates', async () => {
  const emoji = { id: '123456789012345678', name: 'pepe', animated: true, available: true }
  assert.deepEqual(emojiImageUrls(emoji), [
    'https://cdn.discordapp.com/emojis/123456789012345678.png?size=128',
    'https://cdn.discordapp.com/emojis/123456789012345678.gif?size=128',
    'https://cdn.discordapp.com/emojis/123456789012345678.webp?size=128',
    'https://cdn.discordapp.com/emojis/123456789012345678.jpg?size=128',
  ])
  const urls = []
  const fetchImpl = async url => {
    urls.push(url)
    if (url.endsWith('.png?size=128')) return new Response('missing', { status: 404 })
    if (url.endsWith('.gif?size=128')) return new Response(gifBytes, { status: 200 })
    throw new Error('unexpected fallback request')
  }
  const image = await downloadEmojiImage(emoji, { signal: new AbortController().signal, fetchImpl })
  assert.equal(image?.mimeType, 'image/gif')
  assert.ok(image?.data.equals(gifBytes))
  assert.equal(urls.length, 2)
  const failed = await downloadEmojiImage(emoji, { signal: new AbortController().signal,
    fetchImpl: async () => new Response('nope', { status: 403 }) })
  assert.equal(failed, undefined)
})

test('collecting images reports unavailable or failed emojis without aborting the sheet', async () => {
  const emojis = [
    { id: '123456789012345678', name: 'good', animated: false, available: true },
    { id: '223456789012345678', name: 'unavailable', animated: false, available: false },
    { id: '323456789012345678', name: 'broken', animated: false, available: true },
  ]
  const fetchImpl = async url => url.includes('123456789012345678')
    ? new Response(webpBytes, { status: 200 })
    : new Response('gone', { status: 404 })
  const { items, missingNames } = await collectEmojiImages(emojis, {
    signal: new AbortController().signal, fetchImpl, concurrency: 2,
  })
  assert.equal(items.length, 3)
  assert.equal(items[0].image?.mimeType, 'image/webp')
  assert.equal(items[1].image, undefined)
  assert.equal(items[2].image, undefined)
  assert.deepEqual(missingNames, ['broken', 'unavailable'])
})
