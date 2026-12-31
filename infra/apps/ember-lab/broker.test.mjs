import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer, request } from 'node:http'
import { once } from 'node:events'
import { setTimeout as wait } from 'node:timers/promises'
import { createBroker } from './broker.mjs'

const b64 = body => (Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body))).toString('base64')

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'lab-test-'))
  const handle = await createBroker(dir)
  const app = createServer((req, res) => {
    handle(req, res, req.headers['x-test-user']).catch(err => res.destroy(err))
  })
  app.listen(0, '127.0.0.1')
  await once(app, 'listening')
  t.after(async () => {
    app.closeAllConnections()
    app.close()
    await rm(dir, { recursive: true })
  })
  let token
  async function pair() {
    token = randomBytes(32).toString('hex')
    await writeFile(join(dir, 'board.sha256'), createHash('sha256').update(token).digest('hex') + '\n')
  }
  function call(path, options = {}) {
    const { method = 'POST', body = Buffer.alloc(0), headers = {}, signal } = options
    return new Promise((resolve, reject) => {
      const req = request({
        agent: false, host: '127.0.0.1', port: app.address().port, path, method, signal,
        headers: { 'content-length': body.length, ...headers }
      }, async res => {
        const chunks = []
        for await (const chunk of res) chunks.push(chunk)
        const raw = Buffer.concat(chunks)
        resolve({
          status: res.statusCode, headers: res.headers, raw,
          json: res.headers['content-type'] === 'application/json' ? JSON.parse(raw) : null
        })
      })
      req.on('error', reject)
      req.end(body)
    })
  }
  function device(path, options = {}) {
    return call('/bridge/' + path, {
      ...options, headers: { authorization: 'Bearer ' + token, ...options.headers }
    })
  }
  const poll = signal => device('poll', { signal })
  const result = (id, body, status = 200) =>
    device('result', { body: Buffer.from(JSON.stringify({ id, status, body: b64(body) })) })
  const ide = (path, options = {}) => call(path, {
    method: path.startsWith('/state') || path === '/preview.jpg' ? 'GET' : 'POST',
    ...options,
    headers: { 'x-test-user': 'user#1', ...options.headers }
  })
  // Establish the first long poll before the client starts sending commands.
  async function ready() {
    const first = poll()
    const second = poll()
    const initial = await Promise.race([first, second])
    assert.equal(initial.status, 204)
    const client = ide('/state')
    const packet = (await Promise.all([first, second])).find(r => r.status === 200).json
    assert.equal((await result(packet.id, { mine: false })).status, 204)
    assert.equal((await client).status, 200)
  }
  return { call, pair, ide, device, poll, result, ready }
}

test('only a paired host can poll, only a signed-in IDE can enqueue', async t => {
  const { call, pair, ide, device } = await fixture(t)
  assert.equal((await device('poll')).status, 401)
  await pair()
  assert.equal((await call('/bridge/poll')).status, 401)
  assert.equal((await device('poll', { headers: { authorization: 'Bearer ' + '0'.repeat(64) } })).status, 401)
  assert.equal((await call('/take', { headers: { 'x-ember-user': 'spoof' } })).status, 401)
  assert.equal((await ide('/take')).status, 503)
  assert.equal((await ide('/state')).status, 503)
})

test('reject invalid paths, methods, lengths, duplicate lease and empty uploads before enqueue', async t => {
  const { ide, device, pair } = await fixture(t)
  await pair()
  assert.equal((await device('poll', { method: 'GET' })).status, 405)
  assert.equal((await device('poll', { body: Buffer.of(1) })).status, 413)
  assert.equal((await device('result', { body: Buffer.from('{') })).status, 400)
  for (const path of ['/state?after=-1', '/state?after=123456789012345678901', '/state?name=other',
    '/state?after=1&after=2', '/preview.jpg?file=hello', '/take?user=spoof', '/flash?mode=bad', '/bridge/fake']) {
    assert.equal((await ide(path)).status, 404)
  }
  assert.equal((await ide('/state', { method: 'POST' })).status, 405)
  assert.equal((await ide('/take', { method: 'GET' })).status, 405)
  assert.equal((await ide('/uart')).status, 400)
  assert.equal((await ide('/flash')).status, 400)
  assert.equal((await ide('/take', { body: Buffer.of(1) })).status, 413)
  assert.equal((await ide('/uart', { headers: { 'content-length': 1048577 } })).status, 413)
  assert.equal((await ide('/flash', { headers: { 'content-length': 8388609 } })).status, 413)
  assert.equal((await ide('/reset')).status, 403)
  assert.equal((await ide('/reset', { headers: { 'x-ember-lease': ['one','two'] } })).status, 400)
})

test('one-shot binary delivery, server-derived identity, lease forwarding, out-of-order results', async t => {
  const { ide, poll, result, ready, pair } = await fixture(t)
  await pair()
  await ready()
  const bytes = Buffer.of(0, 255, 10, 13, 11)
  const upload = ide('/flash?mode=sram', {
    body: bytes, headers: { 'x-ember-lease': 'reserved', 'x-ember-user': 'spoof' }
  })
  const first = (await poll()).json
  assert.deepEqual(first, {
    id: first.id, user: 'user#1', path: '/flash?mode=sram', lease: 'reserved', body: b64(bytes)
  })
  const read = ide('/state?after=421', { headers: { 'x-test-user': 'user#2' } })
  const second = (await poll()).json
  assert.equal(second.user, 'user#2')
  assert.equal(second.path, '/state?after=421')
  assert.equal(second.lease, null)
  assert.notEqual(first.id, second.id)
  assert.equal((await result(second.id, { holder: 'user#1', mine: false })).status, 204)
  const status = await read
  assert.equal(status.headers['cache-control'], 'no-store')
  assert.equal(status.json.mine, false)
  assert.equal((await result(second.id, { mine: true })).status, 404)
  assert.equal((await result(first.id, { error: 'expired' }, 403)).status, 204)
  assert.equal((await upload).status, 403)

  const jpeg = Buffer.of(255,216,0,1,255,217)
  const preview = ide('/preview.jpg')
  const packet = (await poll()).json
  await result(packet.id, jpeg)
  const frame = await preview
  assert.equal(frame.headers['content-type'], 'image/jpeg')
  assert.deepEqual(frame.raw, jpeg)
})

test('key rotation removes old polls and invalidates outstanding operations', async t => {
  const { ide, poll, result, ready, pair } = await fixture(t)
  await pair()
  await ready()
  const command = ide('/take')
  const job = (await poll()).json
  const oldPoll = poll()
  await wait(40)
  await pair()
  assert.equal((await ide('/state')).status, 503)
  assert.equal((await oldPoll).status, 204)
  const interrupted = await command
  assert.equal(interrupted.status, 503)
  assert.match(interrupted.json.error, /unknown/)
  assert.equal((await result(job.id, { message: 'late' })).status, 404)
})

test('disconnected clients, queue limits and malformed board responses cannot replay writes', async t => {
  const { ide, poll, result, ready, pair } = await fixture(t)
  await pair()
  await ready()
  const controller = new AbortController()
  const dropped = Array.from({ length: 6 }, () =>
    ide('/take', { signal: controller.signal }).catch(err => err.name))
  await wait(40)
  assert.equal((await ide('/take')).status, 429)
  controller.abort()
  for (const item of await Promise.all(dropped)) assert.equal(item, 'AbortError')
  await wait(40)
  const next = ide('/release')
  const packet = (await poll()).json
  assert.equal(packet.path, '/release')
  assert.equal((await result(packet.id, Buffer.from('<not json>'))).status, 400)
  assert.equal((await next).status, 502)
})

test('queued commands expire when the board fails to open the next poll', async t => {
  const { ide, pair, ready } = await fixture(t)
  await pair()
  await ready()
  assert.equal((await ide('/reset', { headers: { 'x-ember-lease': 'holder' } })).status, 503)
  assert.equal((await ide('/state')).status, 503)
})
