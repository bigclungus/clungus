// Public desktop OIDC client. The IDE retains the verifier and redeems the
// code at the provider. The isolated relay verifies only against pinned keys.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { createLocalJWKSet, jwtVerify } from 'jose'

const hex = /^[0-9a-f]{64}$/
const secret = () => randomBytes(32).toString('hex')
const loginTTL = 300_000
const sessionTTL = 24 * 60 * 60 * 1000
const maxLogins = 256
const maxSessions = 1024

function send(res, status, value, html = false) {
  if (res.destroyed || res.writableEnded) return
  const body = Buffer.from(html ? value : JSON.stringify(value))
  res.writeHead(status, {
    'Content-Type': html ? 'text/html; charset=utf-8' : 'application/json',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
  }).end(body)
}

function browser(res, ok) {
  // Never reflect codes, state, provider errors or identity data into HTML.
  const text = ok ? 'Return to Ember to finish signing in. You can close this tab.'
    : 'Sign-in did not complete. Return to Ember and try again.'
  send(res, ok ? 200 : 400, '<!doctype html><html lang="en"><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<title>Ember Lab</title><main><h1>Ember Lab</h1><p>' + text + '</p></main></html>', true)
}

function fail(res, status) {
  send(res, status, { error: 'Lab sign-in unavailable or expired' })
}

function bearer(req) {
  if ('origin' in req.headers || req.headersDistinct?.authorization?.length > 1) return
  return /^Bearer ([0-9a-f]{64})$/.exec(req.headers.authorization ?? '')?.[1]
}

async function body(req, res, limit) {
  const size = req.headers['content-length'] ?? '0'
  if ('transfer-encoding' in req.headers || !/^\d{1,10}$/.test(size) ||
      req.headersDistinct?.['content-length']?.length > 1) return fail(res, 400)
  if (Number(size) > limit) return fail(res, 413)
  if (!limit) return {}
  if (!Number(size) || !/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) {
    return fail(res, 400)
  }
  const timer = setTimeout(() => {
    fail(res, 408)
    req.destroy()
  }, 8000)
  try {
    const data = Buffer.alloc(Number(size))
    let offset = 0
    for await (const chunk of req) {
      if (offset + chunk.length > data.length) return fail(res, 400)
      offset += chunk.copy(data, offset)
    }
    if (offset !== data.length) return fail(res, 400)
    const parsed = JSON.parse(data.toString('utf8'))
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
  } catch {
    // Drop interrupted uploads and invalid JSON without logging the body.
  } finally {
    clearTimeout(timer)
  }
  fail(res, 400)
}

function identity(payload) {
  // Only a display label comes from the profile. Bind the lease name to a
  // stable subject suffix so equal or truncated nicknames cannot share it.
  const raw = [payload.preferred_username, payload.name].find(v => typeof v === 'string' && v.trim())
  const name = raw?.normalize('NFKC').replace(/[^a-zA-Z0-9._-]+/g, ' ').trim().slice(0, 24).trim() || 'User'
  const digest = createHash('sha256').update(payload.sub).digest()
  return {
    user: name + ' #' + digest.toString('base64url').slice(0, 22),
    subject: digest.toString('hex')
  }
}

export function createAuth({ clientId, jwks, issuer = 'https://auth.jxh.io',
  base = 'https://apps.clung.us/ember-lab' }) {
  const pending = new Map()
  const sessions = new Map()
  let busy = 0
  const keys = typeof clientId === 'string' && clientId.trim() && Array.isArray(jwks?.keys) &&
    jwks.keys.length ? createLocalJWKSet(jwks) : null

  function revoke(token) {
    const session = sessions.get(token)
    if (!session) return false
    sessions.delete(token)
    clearTimeout(session.timer)
    session.controller.abort()
    return true
  }

  function lookup(req) {
    const token = bearer(req)
    const session = sessions.get(token)
    if (!session) return
    if (session.expires <= Date.now()) return void revoke(token)
    return session
  }

  const account = req => lookup(req)?.user
  const subject = req => lookup(req)?.subject
  const signal = req => lookup(req)?.controller.signal

  function callback(req, res) {
    if (req.method !== 'GET' || req.url.length > 8192) return browser(res, false)
    const query = new URLSearchParams(req.url.slice('/callback'.length))
    const state = query.get('state')
    const item = pending.get(state)
    if (query.getAll('state').length !== 1 || !item || item.code || item.exchanged) {
      return browser(res, false)
    }
    const code = query.get('code')
    if (query.has('error') || query.getAll('code').length !== 1 || !/^[!-~]{1,4096}$/.test(code)) {
      pending.delete(state)
      return browser(res, false)
    }
    item.code = code
    browser(res, true)
  }

  async function handle(req, res) {
    if (!keys) return fail(res, 503)
    if (busy >= 32) return fail(res, 429)
    const now = Date.now()
    for (const [state, item] of pending) if (item.expires <= now) pending.delete(state)
    for (const [token, item] of sessions) if (item.expires <= now) revoke(token)
    if (req.url.split('?')[0] === '/callback') return callback(req, res)
    if ('origin' in req.headers) return fail(res, 403)
    if (req.method !== 'POST') return fail(res, 405)
    if (!['/login', '/exchange', '/session', '/logout'].includes(req.url)) return fail(res, 404)
    busy++
    try {
      const data = await body(req, res, req.url === '/logout' ? 0 : req.url === '/session' ? 65536 : 1024)
      if (!data || res.destroyed) return
      if (req.url === '/logout') {
        if (!revoke(bearer(req))) return fail(res, 401)
        return send(res, 200, {})
      }

      const { state, verifier, challenge, id_token: idToken } = data
      if (typeof state !== 'string' || !hex.test(state)) return fail(res, 400)
      if (req.url === '/login') {
        if (typeof challenge !== 'string' || !/^[a-zA-Z0-9_-]{43}$/.test(challenge) ||
            Buffer.from(challenge, 'base64url').toString('base64url') !== challenge) return fail(res, 400)
        if (pending.has(state)) return fail(res, 409)
        if (pending.size >= maxLogins) return fail(res, 429)
        const nonce = secret()
        pending.set(state, { challenge, nonce, created: now, expires: now + loginTTL })
        const auth = new URL('/authorize', issuer)
        auth.search = new URLSearchParams({
          response_type: 'code', client_id: clientId, redirect_uri: base + '/callback',
          scope: 'openid profile', state, nonce, code_challenge_method: 'S256', code_challenge: challenge
        }).toString()
        return send(res, 200, { url: auth.href })
      }

      const item = pending.get(state)
      if (!item || item.expires <= Date.now() || typeof verifier !== 'string' || !hex.test(verifier) ||
          !timingSafeEqual(createHash('sha256').update(verifier).digest(), Buffer.from(item.challenge, 'base64url'))) {
        return fail(res, 403)
      }
      if (req.url === '/exchange') {
        if (item.exchanged) return fail(res, 409)
        if (!item.code) return send(res, 202, {})
        const code = item.code
        delete item.code
        item.exchanged = true
        return send(res, 200, { code, client_id: clientId })
      }

      if (!item.exchanged || typeof idToken !== 'string') return fail(res, 403)
      // Claim this attempt before the async verification. A duplicated request
      // cannot issue a second session, including after an invalid response.
      pending.delete(state)
      const { payload } = await jwtVerify(idToken, keys, {
        algorithms: ['RS256'], issuer, audience: clientId,
        requiredClaims: ['sub', 'nonce', 'exp', 'iat']
      })
      const aud = payload.aud
      const exact = aud === clientId || (Array.isArray(aud) && aud.length === 1 && aud[0] === clientId)
      const issued = Date.now()
      if (!exact || (payload.azp !== undefined && payload.azp !== clientId) ||
          typeof payload.sub !== 'string' || !/^[!-~]{1,255}$/.test(payload.sub) ||
          payload.nonce !== item.nonce || !Number.isSafeInteger(payload.iat) ||
          !Number.isSafeInteger(payload.exp) || payload.exp <= payload.iat ||
          payload.iat * 1000 < item.created - 30000 || payload.iat * 1000 > issued + 30000 ||
          payload.exp * 1000 <= issued || item.expires <= issued) return fail(res, 403)
      if (sessions.size >= maxSessions) return fail(res, 429)
      const token = secret()
      // The validated ID token proves sign-in once. Chat and Lab share the
      // resulting application session, with a fixed expiry and one logout.
      const expires = issued + sessionTTL
      const controller = new AbortController()
      // A stream may still be active even if no new requests arrive.
      const timer = setTimeout(() => revoke(token), sessionTTL).unref()
      sessions.set(token, { ...identity(payload), expires, controller, timer })
      send(res, 200, { token, expires })
    } catch {
      fail(res, 403)
    } finally {
      busy--
    }
  }

  return { handle, account, subject, signal }
}
