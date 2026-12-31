// Local issuer, public test keys and an ephemeral loopback HTTP fixture only.
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createServer, request } from 'node:http'
import test from 'node:test'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { createAuth } from './auth.mjs'

const { privateKey, publicKey } = await generateKeyPair('RS256')
const jwks = { keys: [{ ...await exportJWK(publicKey), kid: 'test-signing-key', alg: 'RS256', use: 'sig' }] }
const clientId = 'desktop-test'
const issuer = 'https://auth.jxh.io'
const secret = () => randomBytes(32).toString('hex')

async function fixture(t, options = {}) {
  const auth = createAuth({ clientId, jwks, ...options })
  const app = createServer((req, res) => {
    auth.handle(req, res).catch(err => res.destroy(err))
  })
  app.listen(0, '127.0.0.1')
  await once(app, 'listening')
  t.after(() => {
    app.closeAllConnections()
    app.close()
  })

  function call(path, payload, headers = {}, method = 'POST') {
    return new Promise((resolve, reject) => {
      const body = payload === undefined ? '' : JSON.stringify(payload)
      const req = request({
        host: '127.0.0.1', port: app.address().port, method, path, agent: false,
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), ...headers }
      }, async res => {
        const chunks = []
        for await (const chunk of res) chunks.push(chunk)
        const text = Buffer.concat(chunks).toString()
        resolve({ status: res.statusCode, headers: res.headers, text,
          json: res.headers['content-type'] === 'application/json' ? JSON.parse(text) : undefined })
      })
      req.on('error', reject)
      req.end(body)
    })
  }

  async function begin() {
    const state = secret()
    const verifier = secret()
    const challenge = createHash('sha256').update(verifier).digest('base64url')
    const reply = await call('/login', { state, challenge })
    assert.equal(reply.status, 200)
    assert.equal(reply.headers['cache-control'], 'no-store')
    assert.ok(!reply.text.includes(verifier))
    const url = new URL(reply.json.url)
    return { state, verifier, nonce: url.searchParams.get('nonce'), url, challenge }
  }

  const callback = query => call('/callback?' + new URLSearchParams(query), undefined, {}, 'GET')
  async function grant() {
    const { state, verifier, nonce } = await begin()
    const code = secret()
    const done = await callback({ state, code })
    assert.equal(done.status, 200)
    assert.equal(done.headers['referrer-policy'], 'no-referrer')
    assert.equal(done.headers['cache-control'], 'no-store')
    assert.ok(!done.text.includes(state) && !done.text.includes(code))
    const response = await call('/exchange', { state, verifier })
    assert.deepEqual(response.json, { code, client_id: clientId })
    return { state, verifier, nonce }
  }

  async function finish({ state, verifier, nonce }, changes = {}, kid = 'test-signing-key') {
    const now = Math.floor(Date.now() / 1000)
    const token = await new SignJWT({
      nonce, iss: issuer, sub: 'u-1', aud: [clientId], azp: clientId,
      preferred_username: 'Example User', iat: now, exp: now + 7200, ...changes
    }).setProtectedHeader({ alg: 'RS256', kid }).sign(privateKey)
    return call('/session', { state, verifier, id_token: token })
  }

  const lookup = fn => (token, headers = {}) => fn({ headers: { authorization: 'Bearer ' + token, ...headers } })
  return { begin, call, grant, finish, callback, user: lookup(auth.account), subject: lookup(auth.subject),
    signal: lookup(auth.signal) }
}

test('desktop PKCE login binds the callback to one verifier, nonce and issuer', async t => {
  const { begin, call, finish, callback, user, subject, signal } = await fixture(t)
  const login = await begin()
  const { state, verifier, challenge, url, nonce } = login
  assert.equal(url.origin + url.pathname, issuer + '/authorize')
  assert.match(nonce, /^[0-9a-f]{64}$/)
  assert.notEqual(nonce, (await begin()).nonce)
  for (const [name, value] of Object.entries({
    client_id: clientId, redirect_uri: 'https://apps.clung.us/ember-lab/callback',
    scope: 'openid profile', state, response_type: 'code',
    code_challenge: challenge, code_challenge_method: 'S256'
  })) assert.deepEqual(url.searchParams.getAll(name), [value])
  assert.equal((await call('/login', { state, challenge })).status, 409)
  assert.equal((await call('/exchange', { state, verifier })).status, 202)
  assert.equal((await finish(login)).status, 403)
  assert.equal((await callback({ state: secret(), code: 'unknown' })).status, 400)
  assert.equal((await callback({ state, code: 'accepted' })).status, 200)
  assert.equal((await callback({ state, code: 'again' })).status, 400)
  assert.equal((await call('/exchange', { state, verifier: secret() })).status, 403)
  assert.deepEqual((await call('/exchange', { state, verifier })).json, { code: 'accepted', client_id: clientId })
  assert.equal((await call('/exchange', { state, verifier })).status, 409)
  assert.equal((await finish({ ...login, verifier: secret() })).status, 403)
  const pair = await Promise.all([finish(login), finish(login)])
  assert.deepEqual(pair.map(r => r.status).sort(), [200, 403])
  const { token } = pair.find(r => r.status === 200).json
  assert.match(token, /^[0-9a-f]{64}$/)
  assert.match(user(token), /^Example User #[A-Za-z0-9_-]{22}$/)
  assert.equal(subject(token), createHash('sha256').update('u-1').digest('hex'))
  assert.equal(user(token, { origin: 'https://example.org' }), undefined)
  assert.equal(subject(token, { origin: 'https://example.org' }), undefined)
  assert.equal(user(secret()), undefined)
  assert.equal(subject(secret()), undefined)
  const stream = signal(token)
  assert.equal(stream.aborted, false)
  assert.equal((await call('/logout', undefined, { authorization: 'Bearer ' + token })).status, 200)
  assert.equal(stream.aborted, true)
  assert.equal(signal(token), undefined)
  assert.equal(subject(token), undefined)
  assert.equal(user(token), undefined)
  assert.equal((await call('/logout', undefined, { authorization: 'Bearer ' + token })).status, 401)
})

test('reject untrusted, expired or incorrectly bound ID tokens', async t => {
  const { grant, finish } = await fixture(t)
  const now = Math.floor(Date.now() / 1000)
  for (const changes of [
    { iss: 'https://other.example' }, { aud: 'another-app' }, { aud: [clientId, 'another-app'] },
    { azp: 'another-app' }, { exp: now - 1 }, { exp: undefined }, { iat: undefined },
    { iat: now + 120 }, { iat: now - 3600 }, { sub: '' }, { sub: undefined },
    { nonce: undefined }, { nonce: secret() }
  ]) {
    const attempt = await grant()
    assert.equal((await finish(attempt, changes)).status, 403)
    assert.equal((await finish(attempt)).status, 403)
  }
  assert.equal((await finish(await grant(), {}, 'untrusted')).status, 403)
})

test('leases distinguish matching names and chat rate limits survive profile changes', async t => {
  const { grant, finish, user, subject } = await fixture(t)
  const common = { preferred_username: 'Ada\r\n☃##Lee', aud: clientId, azp: undefined }
  const a = (await finish(await grant(), common)).json.token
  const again = (await finish(await grant(), common)).json.token
  const b = (await finish(await grant(), { ...common, sub: 'u-2' })).json.token
  const renamed = (await finish(await grant(), { preferred_username: 'Another name' })).json.token
  assert.match(user(a), /^Ada Lee #[A-Za-z0-9_-]{22}$/)
  assert.equal(user(a), user(again))
  assert.notEqual(user(a), user(b))
  assert.ok(user(a).length <= 48)
  assert.equal(subject(a), subject(renamed))
  assert.notEqual(subject(a), subject(b))
})

test('shared session lasts exactly 24 hours from verification regardless of ID token lifetime', async t => {
  const { grant, finish, user, subject, signal } = await fixture(t)
  const attempt = await grant()
  const issued = Date.now() + 5000
  let clock = issued
  t.mock.method(Date, 'now', () => clock)
  const { token, expires } = (await finish(attempt, { exp: Math.floor(issued / 1000) + 90 })).json
  const stream = signal(token)
  assert.equal(expires, issued + 86_400_000)
  clock = expires - 1
  assert.ok(user(token))
  assert.ok(subject(token))
  clock = expires
  assert.equal(subject(token), undefined)
  assert.equal(stream.aborted, true)
  assert.equal(user(token), undefined)
})

test('live streams end on expiration even without another request', async t => {
  const { grant, finish, signal } = await fixture(t)
  const attempt = await grant()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { token } = (await finish(attempt)).json
  const stream = signal(token)
  t.mock.timers.tick(86_399_999)
  assert.equal(stream.aborted, false)
  t.mock.timers.tick(1)
  assert.equal(stream.aborted, true)
  assert.equal(signal(token), undefined)
})

test('purging an expired session aborts only its own streams', async t => {
  const { begin, grant, finish, signal } = await fixture(t)
  const first = (await finish(await grant())).json
  const old = signal(first.token)
  let clock = Date.now() + 10000
  t.mock.method(Date, 'now', () => clock)
  const second = (await finish(await grant())).json
  const current = signal(second.token)
  clock = first.expires
  await begin()
  assert.equal(old.aborted, true)
  assert.equal(current.aborted, false)
  assert.equal(signal(second.token), current)
})

test('browser denial consumes the flow, expired grants are not redeemed', async t => {
  const { begin, call, callback } = await fixture(t)
  const { state, verifier } = await begin()
  const denied = await callback({ state, error: 'access_denied', error_description: 'private message' })
  assert.equal(denied.status, 400)
  assert.ok(!denied.text.includes('private message'))
  assert.equal((await call('/exchange', { state, verifier })).status, 403)
  const old = await begin()
  const later = Date.now() + 301_000
  t.mock.method(Date, 'now', () => later)
  assert.equal((await callback({ state: old.state, code: 'late' })).status, 400)
})

test('reject unavailable configuration, malformed or browser API calls and excessive bodies', async t => {
  for (const setup of [{ clientId: '' }, { jwks: null }]) {
    assert.equal((await (await fixture(t, setup)).call('/login', {})).status, 503)
  }
  const { call } = await fixture(t)
  assert.equal((await call('/login', { state: secret(), challenge: 'bad' })).status, 400)
  assert.equal((await call('/login', { state: secret() }, { origin: 'null' })).status, 403)
  assert.equal((await call('/login', {}, { 'content-type': 'text/plain' })).status, 400)
  assert.equal((await call('/exchange', { verifier: 'x'.repeat(2048) })).status, 413)
  assert.equal((await call('/login', undefined, {}, 'GET')).status, 405)
})
