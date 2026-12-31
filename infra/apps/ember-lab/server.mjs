import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createAuth } from './auth.mjs'
import { createBroker } from './broker.mjs'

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
const actions = new Set(['/login', '/exchange', '/session', '/logout'])

const app = createServer(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Referrer-Policy', 'no-referrer')
  try {
    if (req.method === 'GET' && req.url === '/healthz') return res.writeHead(204).end()
    if (req.method === 'GET' && req.url === '/') {
      const host = broker.online() ? 'Connected' : 'Offline'
      const login = config.clientId ? 'Configured' : 'Awaiting provider registration'
      return res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }).end(
        'Ember Lab\n\nOpen Board Lab in Ember IDE for desktop to sign in.\n\nUSB host   ' + host +
        '\nSign-in    ' + login + '\n')
    }
    if ('origin' in req.headers) return res.writeHead(403).end()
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
