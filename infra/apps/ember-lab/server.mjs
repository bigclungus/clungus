import { createServer, request } from 'node:http'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createAuth } from './auth.mjs'
import { createBroker } from './broker.mjs'
import { createVideo } from './video.mjs'

function credentials(dir) {
  try {
    const clientId = readFileSync(join(dir, 'client-id'), 'utf8').trim()
    const jwks = JSON.parse(readFileSync(join(dir, 'jwks.json'), 'utf8'))
    if (/^[a-zA-Z0-9._~-]{1,256}$/.test(clientId) && Array.isArray(jwks.keys) &&
        jwks.keys.length && jwks.keys.every(k => k.kty === 'RSA' && !k.d && k.n && k.e)) {
      return { clientId, jwks }
    }
  } catch {
    // The USB host can pair before the OIDC client is provisioned.
  }
  return {}
}

const dir = process.env.DATA_DIR
const config = credentials(dir)
const auth = createAuth(config)
const broker = await createBroker(dir)
const video = createVideo(dir)
const actions = new Set(['/login', '/exchange', '/session', '/logout'])

// The worker has a separate listener mounted only in Lab's data directory.
// Use a fixed path and fresh headers so neither the bearer nor a caller's
// claimed identity can reach the model service. Logout cancels live streams.
function chat(req, res) {
  const subject = auth.subject(req)
  const signal = auth.signal(req)
  if (!subject || !signal) return res.writeHead(401).end()
  const path = req.url.slice('/relay'.length)
  const list = path === '/models'
  if (!list && path !== '/responses' && path !== '/chat/completions') return res.writeHead(404).end()
  if (req.method !== (list ? 'GET' : 'POST')) return res.writeHead(405).end()
  const length = Number(req.headers['content-length'] || 0)
  if ('transfer-encoding' in req.headers || !Number.isSafeInteger(length) ||
      (list ? length !== 0 : length <= 0)) return res.writeHead(400).end()
  if (length > 140000) return res.writeHead(413).end()
  if (!list && !/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) {
    return res.writeHead(415).end()
  }
  res.setHeader('Cache-Control', 'private, no-store, no-transform')
  const upstream = request({
    socketPath: join(dir, 'chat.sock'), path, method: req.method, signal, agent: false,
    headers: { 'x-ember-subject': subject, 'content-type': 'application/json', 'content-length': length }
  }, reply => {
    res.writeHead(reply.statusCode ?? 502, {
      'content-type': reply.headers['content-type'] || 'application/json',
      'x-accel-buffering': 'no'
    })
    reply.on('error', () => res.destroy()).pipe(res)
  })
  upstream.on('error', () => {
    if (res.headersSent) res.destroy()
    else res.writeHead(signal.aborted ? 401 : 503).end()
  })
  res.on('close', () => upstream.destroy())
  req.pipe(upstream)
}

const app = createServer(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Referrer-Policy', 'no-referrer')
  try {
    if (req.method === 'GET' && req.url === '/healthz') return res.writeHead(204).end()
    if (req.method === 'GET' && req.url === '/') {
      const host = broker.online() ? 'Connected' : 'Offline'
      const hdmi = video.online() ? 'Connected' : 'Offline'
      const login = config.clientId ? 'Configured' : 'Awaiting provider registration'
      return res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }).end(
        'Ember Lab\n\nSign in from Chat or Lab in Ember IDE for desktop.\n\nUSB host   ' + host +
        '\nHDMI       ' + hdmi + '\nSign-in    ' + login + '\n')
    }
    if ('origin' in req.headers) return res.writeHead(403).end()
    if (req.url === '/video/demand' || req.url === '/video/frames') return await video.ingest(req, res)
    if (req.url === '/preview.mjpg' || req.url === '/preview.jpg') {
      if (await video.preview(req, res, auth.signal(req))) return
    }
    if (req.url.startsWith('/relay/')) return chat(req, res)
    if (req.url.split('?')[0] === '/callback' || actions.has(req.url)) {
      return await auth.handle(req, res)
    }
    return await broker(req, res, auth.account(req))
  } catch {
    if (!res.headersSent) res.writeHead(500).end()
    else res.destroy()
  }
})
app.headersTimeout = 10000
app.requestTimeout = 30000
app.listen(process.env.SOCKET_PATH)
