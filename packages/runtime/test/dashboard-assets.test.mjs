import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { request } from 'node:http'
import test from 'node:test'
import { startDashboard } from '../../../dist/packages/runtime/src/job-studio.js'

function get(port, path) {
  return new Promise((resolve, reject) => {
    const req = request({hostname: '127.0.0.1', port, path, method: 'GET'}, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => resolve({status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks)}))
    })
    req.on('error', reject)
    req.end()
  })
}

test('dashboard HTML references content-versioned assets that survive cached scripts', async t => {
  const db = {query: async () => ({rows: []})}
  const temporal = {schedule: {getHandle: () => ({})}, withDeadline: async (_, callback) => callback()}
  const server = await startDashboard({db, temporal}, 0)
  t.after(() => server.close())
  const {port} = server.address

  const htmlResponse = await get(port, '/')
  assert.equal(htmlResponse.status, 200)
  assert.equal(htmlResponse.headers['cache-control'], 'no-cache')
  const html = htmlResponse.body.toString('utf8')
  const cssVersion = /\.\/studio\.css\?v=([a-f0-9]{12})/.exec(html)?.[1]
  const jsVersion = /\.\/studio\.js\?v=([a-f0-9]{12})/.exec(html)?.[1]
  assert.ok(cssVersion, 'stylesheet URL should carry a content version')
  assert.ok(jsVersion, 'script URL should carry a content version')

  const web = new URL('../../../dist/packages/runtime/src/job-studio-web/', import.meta.url)
  const digest = name => createHash('sha256').update(readFileSync(new URL(name, web))).digest('hex').slice(0, 12)
  assert.equal(cssVersion, digest('studio.css'))
  assert.equal(jsVersion, digest('studio.js'))

  const script = await get(port, `/studio.js?v=${jsVersion}`)
  assert.equal(script.status, 200)
  assert.equal(script.headers['content-type'], 'text/javascript; charset=utf-8')
  assert.match(script.body.toString('utf8'), /memory-dialog|memories/)
  assert.deepEqual(script.body, readFileSync(new URL('studio.js', web)))

  const styles = await get(port, `/studio.css?v=${cssVersion}`)
  assert.equal(styles.status, 200)
  assert.equal(styles.headers['content-type'], 'text/css; charset=utf-8')
  assert.deepEqual(styles.body, readFileSync(new URL('studio.css', web)))

  assert.match(html, /<link rel="icon" href="\.\/fav\.ico" type="image\/x-icon">/)
  const icon = await get(port, '/fav.ico')
  assert.equal(icon.status, 200)
  assert.equal(icon.headers['content-type'], 'image/x-icon')
  assert.deepEqual(icon.body, readFileSync(new URL('fav.ico', web)))
})
