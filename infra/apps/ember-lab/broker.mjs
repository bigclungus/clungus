// The IDE is authenticated by the app. The USB host owns all device state,
// checks leases and programs the board. Nothing in transit is persisted.
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const MiB = 1024 * 1024
const resultLimit = 4 * Math.ceil(2 * MiB / 3) + 65536
const uploadLimit = new Map([
  ['/take', 0], ['/release', 0], ['/reset', 0], ['/uart', MiB],
  ['/flash', 8 * MiB], ['/flash?mode=sram', 8 * MiB], ['/flash?mode=flash', 8 * MiB]
])
const boardStatuses = new Set([200, 400, 403, 404, 409, 413, 422, 502, 503, 504])
const statePath = /^\/state(?:\?after=[0-9]{1,20})?$/
const offline = 'Board offline. Check the USB host.'
const unknown = 'Board result unknown. Check device state before retrying.'

function reply(res, status, body = null, type = 'application/json') {
  if (res.destroyed || res.writableEnded) return
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  if (body === null) return res.writeHead(status).end()
  const data = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body))
  res.writeHead(status, { 'Content-Type': type, 'Content-Length': data.length }).end(data)
}

function fail(res, status, error) {
  reply(res, status, { error })
}

function authorized(req, fingerprint) {
  const match = /^Bearer ([a-fA-F0-9]{64})$/.exec(req.headers.authorization ?? '')
  if (!match || req.headersDistinct.authorization.length !== 1 || !fingerprint) return false
  const hash = createHash('sha256').update(match[1], 'ascii').digest()
  return timingSafeEqual(hash, Buffer.from(fingerprint, 'hex'))
}

// Never trust a client-supplied URI, method or streaming body to select
// arbitrary work on the private host. Limits mirror lab/server.py dispatch.
function validate(req, res, limit) {
  const size = req.headers['content-length'] ?? '0'
  if ('transfer-encoding' in req.headers || req.headersDistinct['content-length']?.length > 1 ||
      !/^[0-9]{1,10}$/.test(size)) {
    fail(res, 400, 'Expected a fixed Content-Length')
  } else if (Number(size) > limit) {
    fail(res, 413, 'Maximum payload is ' + limit + ' bytes')
  } else if (limit && !Number(size)) {
    fail(res, 400, 'Empty upload')
  } else {
    return Number(size)
  }
  return null
}

async function readBody(req, res, size) {
  if (!size) return Buffer.alloc(0)
  const timeout = setTimeout(() => {
    if (!res.destroyed && !res.writableEnded) {
      res.setHeader('Connection', 'close')
      fail(res, 408, 'Upload timed out')
    }
    req.destroy()
  }, 20000)
  try {
    const data = Buffer.allocUnsafe(size)
    let offset = 0
    for await (const chunk of req) {
      if (offset + chunk.length > size) throw new Error()
      offset += chunk.copy(data, offset)
    }
    if (offset === size) return data
  } catch {
    // An interrupted upload must never be dispatched.
  } finally {
    clearTimeout(timeout)
  }
  fail(res, 400, 'Incomplete upload')
  return null
}

function boardResponse(job, result) {
  if (!boardStatuses.has(result.status) || typeof result.body !== 'string') return null
  const bytes = Buffer.from(result.body, 'base64')
  if (bytes.toString('base64') !== result.body) return null
  if (job.path === '/preview.jpg' && result.status === 200) {
    if (bytes.length > 2 * MiB || bytes.length < 4 ||
        bytes.readUInt16BE(0) !== 0xffd8 || bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) return null
    return { bytes, type: 'image/jpeg' }
  }
  if (bytes.length > (statePath.test(job.path) ? 160 * 1024 : 8192)) return null
  try {
    const obj = JSON.parse(bytes.toString())
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null
    return { bytes, type: 'application/json' }
  } catch {
    return null
  }
}

export async function createBroker(dataDir) {
  const jobs = new Map()
  let waiting
  let fingerprint = ''
  let graceUntil = 0
  let incomingResults = 0

  function finish(job, status, error) {
    clearTimeout(job.timer)
    jobs.delete(job.id)
    if (error) fail(job.res, status, error)
  }

  function endPoll(status, packet) {
    const poll = waiting
    waiting = undefined
    clearTimeout(poll.timer)
    // Briefly accept a request while the host is opening its next poll.
    graceUntil = performance.now() + 2000
    reply(poll.res, status, packet)
  }

  function pair() {
    if (!waiting || waiting.res.destroyed) return
    for (const job of jobs.values()) {
      if (!job.packet) continue
      if (job.res.destroyed || performance.now() >= job.expires) {
        finish(job, 503, offline)
        continue
      }
      // Remove the packet *before* writing. A timeout sending it or receiving
      // its result must never put a side effect back into the queue.
      const packet = job.packet
      job.packet = null
      job.sent = true
      clearTimeout(job.timer)
      const timeout = job.read ? Math.max(1, job.started + 4200 - performance.now()) : 140000
      job.timer = setTimeout(() => finish(job, 504, unknown), timeout)
      return endPoll(200, packet)
    }
  }

  function pairing() {
    // This is a single operator-owned 65-byte file on the local data disk.
    // Read in delivery order so an earlier read cannot undo a newer rotation.
    let current = ''
    try {
      const text = readFileSync(join(dataDir, 'board.sha256'), 'utf8').trim()
      if (/^[0-9a-f]{64}$/.test(text)) current = text
    } catch {
      // A missing or inaccessible fingerprint revokes the pairing.
    }
    if (current !== fingerprint) {
      // A replacement host cannot inherit old requests. Do not forward a
      // new user's command to the previous host's outstanding long poll.
      fingerprint = current
      if (waiting) endPoll(204)
      graceUntil = 0
      for (const job of jobs.values()) finish(job, 503, job.sent ? unknown : offline)
    }
    return current
  }

  async function bridge(req, res) {
    if (req.method !== 'POST') return fail(res, 405, 'POST required')
    const paired = pairing()
    if (!authorized(req, paired)) return fail(res, 401, 'Board authentication required')
    const poll = req.url === '/bridge/poll'
    const size = validate(req, res, poll ? 0 : resultLimit)
    if (size === null || res.destroyed) return
    if (poll) {
      if (waiting) endPoll(204)
      const done = new Promise(resolve => res.once('close', resolve))
      waiting = { res, timer: setTimeout(() => endPoll(204), 15000) }
      res.once('close', () => {
        if (waiting?.res !== res) return
        clearTimeout(waiting.timer)
        waiting = undefined
        graceUntil = 0
      })
      pair()
      return done
    }
    if (incomingResults >= 12) return fail(res, 429, 'Too many responses')
    incomingResults++
    try {
      const raw = await readBody(req, res, size)
      if (!raw || res.destroyed) return
      if (paired !== pairing()) return fail(res, 401, 'Board session changed')
      let result
      try {
        result = JSON.parse(raw.toString())
      } catch {
        return fail(res, 400, 'Bad response envelope')
      }
      const job = jobs.get(result?.id)
      if (!job?.sent) return fail(res, 404, 'Request no longer pending')
      const data = boardResponse(job, result)
      if (!data) {
        finish(job, 502, unknown)
        return fail(res, 400, 'Bad board response')
      }
      finish(job)
      reply(job.res, result.status, data.bytes, data.type)
      reply(res, 204)
    } finally {
      incomingResults--
    }
  }

  function online() {
    return Boolean(pairing() && (waiting || performance.now() < graceUntil))
  }

  return Object.assign(async function handle(req, res, account) {
    if (req.url === '/bridge/poll' || req.url === '/bridge/result') return bridge(req, res)
    if (typeof account !== 'string' || !account.trim() || [...account].length > 128 ||
        /[\p{C}\p{Z}]/u.test(account.replaceAll(' ', ''))) {
      return fail(res, 401, 'Sign in to Ember Lab')
    }
    const path = req.url
    const read = path === '/preview.jpg' || statePath.test(path)
    if (!read && !uploadLimit.has(path)) return fail(res, 404, 'Unknown lab endpoint')
    if (req.method !== (read ? 'GET' : 'POST')) return fail(res, 405, 'Wrong lab method')
    const size = validate(req, res, read ? 0 : uploadLimit.get(path))
    if (size === null) return
    const lease = req.headers['x-ember-lease'] ?? null
    if (lease !== null && !/^[A-Za-z0-9_-]{1,128}$/.test(lease)) return fail(res, 400, 'Bad board lease')
    if (!read && path !== '/take' && path !== '/release' && !lease) {
      return fail(res, 403, 'Current board lease required')
    }

    if (!pairing() || (!waiting && performance.now() >= graceUntil)) return fail(res, 503, offline)
    if (res.destroyed) return
    let bytes = size
    let own = 0
    for (const job of jobs.values()) {
      bytes += job.size
      if (job.user === account) own++
    }
    if (jobs.size >= 32 || own >= 6 || bytes > 16 * MiB) return fail(res, 429, 'Lab queue full')
    const id = randomUUID()
    const job = { id, user: account, path, read, size, res }
    jobs.set(id, job)
    const done = new Promise(resolve => res.once('close', () => {
      finish(job)
      resolve()
    }))
    const body = await readBody(req, res, size)
    // A large upload can straddle pairing changes, timeouts and disconnects.
    if (size) pairing()
    if (!body || res.destroyed || !jobs.has(id)) return finish(job)
    if (!waiting && performance.now() >= graceUntil) return finish(job, 503, offline)
    job.started = performance.now()
    job.expires = job.started + 2000
    job.packet = { id, user: account, path, lease, body: body.toString('base64') }
    job.timer = setTimeout(() => {
      if (!waiting && graceUntil <= job.expires) graceUntil = 0
      finish(job, 503, offline)
    }, 2000)
    pair()
    return done
  }, { online })
}
