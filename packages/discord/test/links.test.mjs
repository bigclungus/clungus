import assert from 'node:assert/strict'
import test from 'node:test'
import { extractLinks, unfurlContent } from '../../../dist/packages/discord/src/links.js'

const publicResolve = async () => ['93.184.216.34']

test('link extraction trims chat punctuation, keeps balanced parentheses and deduplicates', () => {
  const links = extractLinks('look (https://example.com/page), <https://en.wikipedia.org/wiki/Foo_(bar)> and https://example.com/page')
  assert.deepEqual(links, ['https://example.com/page', 'https://en.wikipedia.org/wiki/Foo_(bar)'])
})

test('x.com links are read through the fxtwitter API', async () => {
  const calls = []
  const fetch = async (url, init) => {
    calls.push(String(url))
    assert.equal(init.redirect, 'manual')
    return new Response(JSON.stringify({
      code: 200,
      tweet: {
        text: '✅ en-VID-ee-uh\n❌ nuh-VID-ee-uh',
        author: { name: 'NVIDIA', screen_name: 'nvidia' },
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  const content = await unfurlContent('what is this saying https://x.com/nvidia/status/2132616627472732374',
    { fetch, resolveHost: publicResolve, timeoutMs: 1000 })
  assert.match(content, /\[link preview: NVIDIA \(@nvidia\) on X: "✅ en-VID-ee-uh\n❌ nuh-VID-ee-uh"\]/)
  assert.deepEqual(calls, ['https://api.fxtwitter.com/nvidia/status/2132616627472732374'])
})

test('ordinary pages use title and description metadata', async () => {
  const html = `<!doctype html><html><head>
    <title>Raw Title</title>
    <meta content="Example &amp; Co" property="og:title">
    <meta name="description" content="Hello &lt;b&gt;world&lt;/b&gt;">
    <meta property="og:site_name" content="Example Site">
    </head><body>ignored</body></html>`
  const fetch = async url => {
    assert.equal(String(url), 'https://example.com/news')
    return new Response(html, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } })
  }
  const content = await unfurlContent('read https://example.com/news', { fetch, resolveHost: publicResolve, timeoutMs: 1000 })
  assert.match(content, /\[link preview: Example Site: Example & Co — Hello world\]/)
})

test('youtube links use oembed', async () => {
  const fetch = async url => {
    assert.match(String(url), /^https:\/\/www\.youtube\.com\/oembed\?url=/)
    return new Response(JSON.stringify({ title: 'Never Gonna Give You Up', author_name: 'Rick Astley' }),
      { status: 200, headers: { 'content-type': 'application/json' } })
  }
  const content = await unfurlContent('https://youtu.be/dQw4w9WgXcQ', { fetch, resolveHost: publicResolve, timeoutMs: 1000 })
  assert.match(content, /\[link preview: YouTube: Never Gonna Give You Up — Rick Astley\]/)
})

test('private addresses and redirects into private networks are never fetched', async () => {
  let fetched = 0
  const fetch = async () => { fetched++; return new Response('secret') }
  const direct = await unfurlContent('http://127.0.0.1/secret', { fetch, resolveHost: publicResolve, timeoutMs: 1000 })
  assert.equal(direct, 'http://127.0.0.1/secret')
  assert.equal(fetched, 0)

  const redirect = await unfurlContent('https://public.example/start', {
    fetch: async url => {
      fetched++
      if (String(url) === 'https://public.example/start')
        return new Response(null, { status: 302, headers: { location: 'http://[::1]/secret' } })
      return new Response('secret')
    },
    resolveHost: publicResolve,
    timeoutMs: 1000,
  })
  assert.equal(redirect, 'https://public.example/start')
  assert.equal(fetched, 1)
})

test('a failing fetch leaves the original message untouched', async () => {
  const fetch = async () => { throw new Error('network down') }
  const content = await unfurlContent('still readable https://example.com/', { fetch, resolveHost: publicResolve, timeoutMs: 1000 })
  assert.equal(content, 'still readable https://example.com/')
})
