import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { createVideo } from './video.mjs'

const jpeg = i => Buffer.of(0xff, 0xd8, i, 0xff, 0xd9)
function batch(...frames) {
  return Buffer.concat(frames.flatMap(frame => {
    const prefix = Buffer.alloc(4)
    prefix.writeUInt32BE(frame.length)
    return [prefix, frame]
  }))
}

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'ember-video-'))
  const video = createVideo(dir)
  const session = new AbortController()
  const token = () => 'Bearer ' + randomBytes(32).toString('hex')
  const viewer = token()
  const sender = token()
  const pin = key => writeFile(join(dir, 'video.sha256'),
    createHash('sha256').update(key.slice(7)).digest('hex') + '\n')
  const app = createServer(async (req, res) => {
    const signal = req.headers.authorization === viewer && session.signal
    try {
      if (req.url.startsWith('/video/')) return await video.ingest(req, res)
      if (!await video.preview(req, res, signal)) res.end('legacy')
    } catch {
      res.destroy()
    }
  })
  app.listen(0, '127.0.0.1')
  await once(app, 'listening')
  t.after(async () => {
    app.closeAllConnections()
    app.close()
    await rm(dir, { recursive: true })
  })
  const url = 'http://127.0.0.1:' + app.address().port
  const get = (path, authorization = viewer) =>
    fetch(url + path, { headers: { authorization }, signal: AbortSignal.timeout(5000) })
  const frame = (n, data = batch(jpeg(1)), authorization = sender) =>
    fetch(url + '/video/frames', {
      method: 'POST', body: data, headers: { authorization, 'x-ember-sequence': String(n) }
    })
  const demand = async () => (await (await get('/video/demand', sender)).json()).active
  const subscribe = async () => {
    const response = get('/preview.mjpg')
    for (let i = 0; !(await demand()); i++) {
      assert.ok(i < 50)
      await wait(10)
    }
    return response
  }
  return { dir, get, frame, demand, pin, sender, viewer, video, session, token, subscribe }
}

test('separate credentials for capture and viewing, legacy fallback, bounded multipart startup', async t => {
  const { pin, sender, viewer, get, frame, demand, video } = await fixture(t)
  assert.equal((await frame(1)).status, 401)
  assert.equal((await get('/preview.mjpg')).status, 404)
  assert.equal(await (await get('/preview.jpg')).text(), 'legacy')
  await pin(sender)
  assert.equal(video.online(), false)
  assert.equal((await frame(1, batch(jpeg(1)), viewer)).status, 401)
  assert.equal((await get('/video/demand', viewer)).status, 401)
  assert.equal((await get('/preview.mjpg', sender)).status, 401)
  assert.equal((await get('/preview.jpg', sender)).status, 401)
  assert.equal(await demand(), true)
  assert.equal(video.online(), true)
  assert.equal((await get('/preview.mjpg')).status, 404)
})

test('incomplete, malformed and oversize batches are rejected atomically', async t => {
  const { pin, sender, get, frame, demand } = await fixture(t)
  await pin(sender)
  assert.equal(await demand(), false)
  assert.equal((await frame('not-numeric')).status, 400)
  assert.equal((await get('/video/frames', sender)).status, 405)
  for (const bytes of [
    Buffer.alloc(0), Buffer.alloc(3), batch(jpeg(1), jpeg(2)).subarray(0, -1),
    batch(jpeg(1), Buffer.alloc(8)), batch(...Array.from({ length: 7 }, (_, i) => jpeg(i))),
    batch(Buffer.alloc(2 * 1024 * 1024 + 1))
  ]) assert.equal((await frame(20, bytes)).status, 400)
  assert.equal((await frame(21, Buffer.alloc(3 * 1024 * 1024 + 1))).status, 413)
  assert.equal(await (await get('/preview.jpg')).text(), 'legacy')
})

test('an idle sender wakes before a legacy IDE snapshot times out', async t => {
  const { pin, sender, demand, frame, get } = await fixture(t)
  await pin(sender)
  assert.equal(await demand(), false)
  const pending = get('/preview.jpg')
  for (let i = 0; !(await demand()); i++) {
    assert.ok(i < 50)
    await wait(10)
  }
  await frame(1, batch(jpeg(9)))
  assert.deepEqual(Buffer.from(await (await pending).arrayBuffer()), jpeg(9))
})

test('local capture marker produces only counters and grants no viewing privileges', async t => {
  const { dir, pin, sender, demand, frame, get } = await fixture(t)
  await pin(sender)
  assert.equal(await demand(), false)
  const marker = join(dir, 'video-check')
  const time = new Date(Date.now() - 14000)
  await writeFile(marker, '')
  await utimes(marker, time, time)
  assert.equal(await demand(), true)
  assert.equal((await get('/preview.mjpg', sender)).status, 401)
  await frame(20, batch(jpeg(1), jpeg(2)))
  await wait(1100)
  const result = JSON.parse(await readFile(join(dir, 'video-result.json')))
  assert.equal(result.received, 2)
  assert.equal(result.published, 2)
  assert.equal(result.bytes, 18)
  assert.ok(result.first_frame_ms >= result.start_ms && result.last_frame_ms > result.first_frame_ms)
  assert.equal(await demand(), false)
})

test('watchers share paced binary frames, old batches are ignored, logout ends streams', async t => {
  const { frame, get, pin, sender, session, subscribe } = await fixture(t)
  await pin(sender)
  const pending = subscribe()
  await wait(30)
  const first = await frame(20, batch(jpeg(1), jpeg(2), jpeg(3), jpeg(4), jpeg(5), jpeg(6)))
  assert.equal(first.status, 204)
  assert.equal(first.headers.get('X-Ember-Active'), '1')
  assert.equal((await frame(10)).status, 204)
  const live = await pending
  assert.equal(live.status, 200)
  assert.equal(live.headers.get('content-type'), 'multipart/x-mixed-replace; boundary=ember-frame')
  assert.match(live.headers.get('cache-control'), /no-store/)
  assert.equal(live.headers.get('x-accel-buffering'), 'no')
  const second = await get('/preview.mjpg')
  assert.equal(second.status, 200)
  const reader = live.body.getReader()
  const expected = Buffer.concat(Array.from({ length: 6 }, (_, i) =>
    Buffer.concat([Buffer.from('--ember-frame\r\nContent-Type: image/jpeg\r\nContent-Length: 5\r\n\r\n'),
      jpeg(i + 1), Buffer.from('\r\n')])))
  const start = performance.now()
  let bytes = Buffer.alloc(0)
  while (bytes.length < expected.length) {
    const { value, done } = await reader.read()
    assert.equal(done, false)
    bytes = Buffer.concat([bytes, value])
  }
  assert.ok(performance.now() - start >= 60)
  assert.deepEqual(bytes, expected)
  const snapshot = await get('/preview.jpg')
  assert.equal(snapshot.headers.get('content-type'), 'image/jpeg')
  assert.deepEqual(Buffer.from(await snapshot.arrayBuffer()), jpeg(6))
  const cutoff = assert.rejects(second.arrayBuffer())
  session.abort()
  await cutoff
  assert.equal((await get('/preview.mjpg')).status, 401)
})

test('rotating the capture pin flushes the queue, stale video ends and releases snapshots', async t => {
  const { get, frame, pin, sender, token, video } = await fixture(t)
  await pin(sender)
  assert.equal((await frame(50, batch(jpeg(1), jpeg(2)))).headers.get('x-ember-active'), '0')
  const before = await get('/preview.mjpg')
  assert.equal(before.status, 200)
  const replacement = token()
  await pin(replacement)
  assert.equal(video.online(), false)
  assert.match(await before.text(), /--ember-frame--/)
  assert.equal((await frame(51)).status, 401)
  assert.equal(await (await get('/preview.jpg')).text(), 'legacy')
  assert.equal((await frame(1, batch(jpeg(42)), replacement)).status, 204)
  const after = await get('/preview.mjpg')
  assert.equal(after.status, 200)
  const bytes = Buffer.from(await after.arrayBuffer())
  assert.ok(bytes.includes(jpeg(42)) && !bytes.includes(jpeg(2)))
  assert.equal(await (await get('/preview.jpg')).text(), 'legacy')
})
