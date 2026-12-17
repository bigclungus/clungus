import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { buildIndex, refreshIndex } from '../../../infra/apps/app-index.mjs'
import { renderIndex } from '../../../infra/apps/clungus-site/index-render.mjs'

const id = ch => ch.repeat(32)
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '../../..')

async function makeAppsRoot() {
  const root = await mkdtemp(join(tmpdir(), 'clungus-app-index-'))
  const write = async (path, content) => {
    await mkdir(dirname(join(root, path)), { recursive: true })
    await writeFile(join(root, path), content)
  }
  await write(`routes/clungus`, `${id('a')} ${id('b')}\n`)
  await write(`releases/${id('a')}/pages.json`, JSON.stringify([
    { path: 'gem/', title: 'gem raytracer', description: 'sparkly' },
    { path: 'shaman/', title: 'type shamans', description: 'oracle' },
    { path: 'missing/', title: 'gone', description: 'not in release' },
    { path: '../escape/', title: 'bad', description: 'nope' },
  ]))
  await write(`releases/${id('a')}/gem/index.html`, '<!doctype html>')
  await write(`releases/${id('a')}/shaman/index.html`, '<!doctype html>')
  await write(`releases/${id('a')}/server.mjs`, '')
  await write(`routes/clungcraft`, `${id('c')} ${id('d')}\n`)
  await write(`releases/${id('c')}/index.html`, '')
  await write(`routes/other-app`, `${id('e')}\n`)
  await write(`releases/${id('e')}/app-index.json`, JSON.stringify({ title: 'other things', description: 'described in release' }))
  await write(`routes/Not-A-Slug`, 'x')
  await write(`routes/broken-route`, 'not-a-release\n')
  return root
}

test('index is derived from routes, releases and page metadata', async () => {
  const appsRoot = await makeAppsRoot()
  try {
    const warnings = []
    const index = buildIndex({
      appsRoot,
      registry: { clungcraft: { title: 'clungcraft', description: 'minecraft bot' } },
      now: new Date('2026-12-17T01:00:00Z'),
      warn: message => warnings.push(message),
    })
    assert.equal(index.version, 1)
    assert.equal(index.generatedAt, '2026-12-17T01:00:00.000Z')
    assert.deepEqual(index.pages.map(page => page.path), ['gem/', 'shaman/'])
    assert.equal(index.pages[0].title, 'gem raytracer')
    assert.deepEqual(index.apps.map(app => app.name), ['clungcraft', 'other-app'])
    assert.equal(index.apps[0].release, id('c'))
    assert.equal(index.apps[0].previous, id('d'))
    assert.equal(index.apps[0].title, 'clungcraft')
    assert.equal(index.apps[0].description, 'minecraft bot')
    assert.equal(index.apps[1].description, 'described in release')
    assert.ok(warnings.some(warning => warning.includes('unexpected route name')))
    assert.ok(warnings.some(warning => warning.includes('malformed route')))
    assert.equal(warnings.filter(warning => warning.includes('malformed page')).length, 1)
  } finally {
    await rm(appsRoot, { recursive: true, force: true })
  }
})

test('refreshIndex writes the same deterministic index each time apart from generatedAt', async () => {
  const appsRoot = await makeAppsRoot()
  try {
    const output = join(appsRoot, 'data', 'clungus', 'index.json')
    const first = refreshIndex({ appsRoot, output, now: new Date('2026-12-17T01:00:00Z'), warn: () => {} })
    assert.equal(first.output, output)
    assert.equal(first.apps, 2)
    assert.equal(first.pages, 2)
    const firstText = await readFile(output, 'utf8')
    const second = refreshIndex({ appsRoot, output, now: new Date('2026-12-17T02:00:00Z'), warn: () => {} })
    const secondText = await readFile(output, 'utf8')
    assert.equal(second.generatedAt, '2026-12-17T02:00:00.000Z')
    assert.equal(firstText.replace(/01:00:00/g, '02:00:00'), secondText)
  } finally {
    await rm(appsRoot, { recursive: true, force: true })
  }
})

test('renderIndex escapes values, skips malformed entries and is stable', () => {
  const data = {
    generatedAt: '2026-12-17T00:00:00Z"><script>',
    pages: [
      { path: 'gem/', title: '<gem> & "friends"', description: "don't panic" },
      { path: '../nope/', title: 'skipped' },
      { path: 'no-title/' },
    ],
    apps: [
      { name: 'clungcraft', title: '</a><script>alert(1)</script>', description: 'a <b>bot</b>', release: id('c') },
      { name: 'Bad Name', release: id('d') },
      { name: 'bad-release', release: 'xyz' },
    ],
  }
  const html = renderIndex(data)
  assert.match(html, /^<section aria-label="app index" data-index-generated="2026-12-17T00:00:00Z&quot;&gt;&lt;script&gt;"><h2>index<\/h2><ul>/)
  assert.match(html, /data-kind="page" data-page="gem\/"><a href="gem\/">&lt;gem&gt; &amp; &quot;friends&quot;<\/a>: don&#39;t panic/)
  assert.match(html, /data-kind="page" data-page="no-title\/"><a href="no-title\/">no-title\/<\/a>/)
  assert.ok(html.includes(`data-kind="app" data-app="clungcraft" data-release="${id('c')}"><a href="../clungcraft/">&lt;/a&gt;&lt;script&gt;alert(1)&lt;/script&gt;</a>: a &lt;b&gt;bot&lt;/b&gt;`))
  assert.doesNotMatch(html, /skipped|Bad Name|bad-release|<script>alert/)
  assert.equal(renderIndex(data), html)
  assert.equal(renderIndex(null), '')
  assert.equal(renderIndex({ apps: [], pages: [] }), '')
  assert.equal(renderIndex({ apps: [{ name: 'Bad', release: 'x' }] }), '')
})

async function freePort() {
  return await new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

test('homepage server renders the app index from DATA_DIR', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'clungus-site-data-'))
  await writeFile(join(dataDir, 'index.json'), JSON.stringify({
    generatedAt: '2026-12-17T00:00:00Z',
    pages: [{ path: 'shaman/', title: 'type shamans', description: 'oracle' }],
    apps: [{ name: 'clungcraft', title: 'clungcraft', description: 'bot <live>', release: id('c') }],
  }))
  await mkdir(join(dataDir, 'haikus'), { recursive: true })
  const port = await freePort()
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: join(repoRoot, 'infra/apps/clungus-site'),
    env: { ...process.env, PORT: String(port), DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  try {
    let html = ''
    for (let attempt = 0; attempt < 50; attempt += 1) {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/`)
        html = await response.text()
        assert.equal(response.status, 200)
        break
      } catch {
        await new Promise(resolve => setTimeout(resolve, 100))
      }
    }
    assert.match(html, /<section aria-label="app index" data-index-generated="2026-12-17T00:00:00Z">/)
    assert.match(html, /<a href="shaman\/">type shamans<\/a>: oracle/)
    assert.match(html, /<a href="..\/clungcraft\/">clungcraft<\/a>: bot &lt;live&gt;/)
    assert.match(html, /<footer>/)
  } finally {
    child.kill('SIGTERM')
    await rm(dataDir, { recursive: true, force: true })
  }
})
