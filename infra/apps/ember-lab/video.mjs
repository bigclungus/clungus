// One upload stream per capture card. Keep video off the board's request
// queue so watching HDMI cannot delay a lease, UART read or programming job.
import { createHash, timingSafeEqual } from 'node:crypto'
import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const MiB = 1024 * 1024
const period = 1000 / 30
const stale = 2000
const boundary = 'ember-frame'

// Each batch contains one to six length-prefixed JPEGs. Validate the
// entire batch before allowing even the first frame to reach a viewer.
function decode(bytes) {
  const frames = []
  for (let at = 0; at < bytes.length;) {
    if (frames.length === 6 || at + 4 > bytes.length) return
    const n = bytes.readUInt32BE(at)
    at += 4
    if (n < 4 || n > 2 * MiB || at + n > bytes.length ||
        bytes.readUInt16BE(at) !== 0xffd8 || bytes.readUInt16BE(at + n - 2) !== 0xffd9) return
    frames.push(bytes.subarray(at, at + n))
    at += n
  }
  return frames
}

function authorized(req, fingerprint) {
  const token = /^Bearer ([a-fA-F0-9]{64})$/.exec(req.headers.authorization ?? '')?.[1]
  if (!token || !fingerprint || req.headersDistinct.authorization.length !== 1) return false
  return timingSafeEqual(createHash('sha256').update(token).digest(), Buffer.from(fingerprint, 'hex'))
}

function empty(req) {
  return !('transfer-encoding' in req.headers) && Number(req.headers['content-length'] ?? 0) === 0
}

export function createVideo(dir) {
  const viewers = new Set()
  const queue = []
  let pin = ''
  let sequence = -1
  let demandUntil = 0
  let onlineUntil = 0
  let latest
  let lastFrame = -Infinity
  let nextFrame = 0
  let playback
  let expiry
  let check

  // An operator can touch video-check on the app VM for a 15-second
  // capture test. This requests frames without granting anyone access.
  function checkCapture() {
    if (check) return
    const now = Date.now()
    let marker
    try {
      marker = statSync(join(dir, 'video-check'), { throwIfNoEntry: false })
    } catch {
      return
    }
    if (!marker?.isFile()) return
    const remaining = Math.floor(marker.mtimeMs) + 15000 - now
    if (remaining <= 0 || remaining > 15000) return
    check = { start_ms: now, received: 0, published: 0, bytes: 0, first_frame_ms: null, last_frame_ms: null }
    setTimeout(() => {
      check.elapsed_ms = Date.now() - now
      try {
        writeFileSync(join(dir, 'video-result.json'), JSON.stringify(check) + '\n', { mode: 0o600 })
      } catch {
        // Failure to write a diagnostic must not stop a live broadcast.
      }
      check = null
    }, remaining).unref()
  }

  function expire() {
    latest = null
    lastFrame = -Infinity
    queue.length = 0
    clearTimeout(playback)
    playback = null
    clearTimeout(expiry)
    for (const { res } of viewers) {
      if (res.destroyed || res.writableEnded) continue
      if (!res.headersSent) res.writeHead(404).end()
      else if (res.writableNeedDrain) res.destroy()
      else res.end('--' + boundary + '--\r\n')
    }
  }

  // Separate from the USB host pin. Revoking a sender discards the old
  // picture and any queued frames, including uploads still in flight.
  function pairing() {
    let current = ''
    try {
      const value = readFileSync(join(dir, 'video.sha256'), 'utf8').trim()
      if (/^[0-9a-f]{64}$/.test(value)) current = value
    } catch {
      // Standalone board hosts may use only the older snapshot protocol.
    }
    if (current !== pin) {
      expire()
      sequence = -1
      onlineUntil = 0
      pin = current
    }
    return pin
  }

  function active() {
    return Boolean(check) || viewers.size > 0 || performance.now() < demandUntil
  }

  function online() {
    return Boolean(pairing() && performance.now() < onlineUntil)
  }

  function write(viewer, frame) {
    const { res } = viewer
    if (res.destroyed || res.writableEnded || res.writableNeedDrain) return
    if (viewer.snapshot) {
      clearTimeout(viewer.first)
      return res.writeHead(200, {
        'Content-Type': 'image/jpeg', 'Content-Length': frame.length,
        'Cache-Control': 'private, no-store, no-transform'
      }).end(frame)
    }
    if (!res.headersSent) {
      clearTimeout(viewer.first)
      res.writeHead(200, {
        'Content-Type': 'multipart/x-mixed-replace; boundary=' + boundary,
        'Cache-Control': 'private, no-store, no-transform',
        'X-Accel-Buffering': 'no'
      })
    }
    res.write('--' + boundary + '\r\nContent-Type: image/jpeg\r\nContent-Length: ' + frame.length + '\r\n\r\n')
    res.write(frame)
    res.write('\r\n')
  }

  // A single clock paces all viewers. Bound latency if uploads bunch up or
  // a client falls behind. No viewer can hold up any other viewer.
  function play() {
    playback = null
    if (!pairing() || !queue.length) return
    lastFrame = performance.now()
    latest = queue.shift()
    if (check) {
      check.published++
      check.first_frame_ms ??= Date.now()
      check.last_frame_ms = Date.now()
    }
    for (const viewer of viewers) write(viewer, latest)
    clearTimeout(expiry)
    expiry = setTimeout(expire, stale).unref()
    nextFrame = (nextFrame + period / 2 < lastFrame ? lastFrame : nextFrame) + period
    schedule()
  }

  function schedule() {
    if (!playback && queue.length) {
      playback = setTimeout(play, Math.max(0, nextFrame - performance.now())).unref()
    }
  }

  let uploads = 0
  async function ingest(req, res) {
    const sender = pairing()
    if (!authorized(req, sender)) return res.writeHead(401).end()
    if (req.url === '/video/demand') {
      if (req.method !== 'GET') return res.writeHead(405).end()
      if (!empty(req)) return res.writeHead(400).end()
      onlineUntil = performance.now() + 5000
      checkCapture()
      return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ active: active() }))
    }
    if (req.method !== 'POST') return res.writeHead(405).end()
    const size = Number(req.headers['content-length'])
    const id = req.headers['x-ember-sequence']
    if ('transfer-encoding' in req.headers || !Number.isSafeInteger(size) || size <= 0 ||
        !/^[0-9]{1,16}$/.test(id) || !Number.isSafeInteger(Number(id))) return res.writeHead(400).end()
    if (size > 3 * MiB) return res.writeHead(413).end()
    if (uploads >= 4) return res.writeHead(429).end()
    uploads++
    const timeout = setTimeout(() => req.destroy(), 4000)
    try {
      const raw = Buffer.allocUnsafe(size)
      let offset = 0
      for await (const chunk of req) {
        if (offset + chunk.length > size) return res.writeHead(400).end()
        offset += chunk.copy(raw, offset)
      }
      if (sender !== pairing()) return res.writeHead(401).end()
      const frames = offset === size && decode(raw)
      if (!frames) return res.writeHead(400).end()
      onlineUntil = performance.now() + 5000
      checkCapture()
      if (check) {
        check.received += frames.length
        check.bytes += size
      }
      if (Number(id) > sequence) {
        sequence = Number(id)
        queue.push(...frames)
        if (queue.length > 8) queue.splice(0, queue.length - 8)
        schedule()
      }
      res.writeHead(204, { 'X-Ember-Active': active() ? '1' : '0' }).end()
    } finally {
      clearTimeout(timeout)
      uploads--
    }
  }

  // Return false only for a snapshot the existing USB host should supply.
  function preview(req, res, signal) {
    if (!signal || signal.aborted) return res.writeHead(401).end()
    if (req.method !== 'GET') return res.writeHead(405).end()
    if (!empty(req)) return res.writeHead(400).end()
    const paired = pairing()
    const fresh = latest && performance.now() - lastFrame < stale
    demandUntil = performance.now() + 5000
    const snapshot = req.url === '/preview.jpg'
    if (snapshot && !fresh && performance.now() >= onlineUntil) return false
    if (!paired) return res.writeHead(404).end()
    if (viewers.size >= 16 || [...viewers].filter(v => v.signal === signal).length >= 4) {
      return res.writeHead(429).end()
    }
    const viewer = { res, signal, snapshot }
    const revoke = () => res.headersSent ? res.destroy() : res.writeHead(401).end()
    signal.addEventListener('abort', revoke, { once: true })
    function cleanup() {
      clearTimeout(viewer.first)
      viewers.delete(viewer)
      signal.removeEventListener('abort', revoke)
    }
    res.once('close', cleanup)
    viewers.add(viewer)
    if (fresh) write(viewer, latest)
    else if (snapshot) {
      // Give an idle producer one demand poll before trying the USB host.
      return new Promise(resolve => {
        res.once('close', () => resolve(true))
        viewer.first = setTimeout(() => {
          cleanup()
          resolve(false)
        }, 1500)
      })
    } else viewer.first = setTimeout(() => res.writeHead(404).end(), 1500)
    return true
  }

  return { ingest, preview, online }
}
