import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { request } from 'node:http'
import test from 'node:test'
import { startDashboard } from '../../../dist/packages/runtime/src/job-studio.js'

test('the domain dashboard requires a valid owner token and the mutation origin', async t => {
  const origin = 'https://dashboard.clung.us'
  const team = 'https://fixture.cloudflareaccess.com'
  const email = 'owner@example.com'
  const audience = 'a'.repeat(64)
  const {publicKey, privateKey} = generateKeyPairSync('rsa', {modulusLength: 2048})
  const foreignKey = generateKeyPairSync('rsa', {modulusLength: 2048}).privateKey
  const key = {...publicKey.export({format:'jwk'}), kid: 'fixture', alg: 'RS256'}
  t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(url, team + '/cdn-cgi/access/certs')
    return Response.json({keys: [key]})
  })

  function token(overrides = {}, signingKey = privateKey) {
    const encode = object => Buffer.from(JSON.stringify(object)).toString('base64url')
    const claims = {iss: team, aud: [audience], sub: 'owner', email, exp: Math.floor(Date.now()/1000)+600, ...overrides}
    const data = encode({kid: 'fixture', alg: 'RS256'})+'.'+encode(claims)
    return data+'.'+sign('RSA-SHA256', Buffer.from(data), signingKey).toString('base64url')
  }

  let pauses = 0
  const db = {query: async () => ({rows: []})}
  const temporal = {schedule: {getHandle: () => ({pause: async () => {pauses++}})}, withDeadline: async (_, callback) => callback()}
  const server = await startDashboard({db, temporal, webAccess: {origin, team, audience, email}}, 0)
  const invited = await startDashboard({db, temporal, webAccess: {origin, team, audience, email, allowInvited: true}}, 0)
  t.after(() => server.close())
  t.after(() => invited.close())
  const {port} = server.address
  const call = (host, path, jwt, mutationOrigin, targetPort = port) => new Promise((resolve, reject) => {
    const req = request({hostname: '127.0.0.1', port: targetPort, path, method: mutationOrigin ? 'POST' : 'GET',
      headers: {host, ...(jwt && {'cf-access-jwt-assertion': jwt}), 'tailscale-user-login': email,
        ...(mutationOrigin && {origin: mutationOrigin, 'content-type': 'application/json'})}}, res => {
      res.resume()
      res.on('end', () => resolve(res.statusCode))
    })
    req.on('error', reject)
    req.end(mutationOrigin ? '{"action":"pause"}' : undefined)
  })
  const host = new URL(origin).host
  assert.equal(await call(host, '/api/jobs'), 403)
  assert.equal(await call(host, '/api/jobs', token({email: 'other@example.com'})), 403)
  assert.equal(await call(host, '/api/jobs', token({aud: ['other']})), 403)
  assert.equal(await call(host, '/api/jobs', token({exp: 1})), 403)
  assert.equal(await call(host, '/api/jobs', token({}, foreignKey)), 403)
  assert.equal(await call('apps.clung.us', '/api/jobs', token()), 404)
  assert.equal(await call(host, '/api/jobs', token()), 200)
  assert.equal(await call(host, '/api/dreams', token(), 'https://apps.clung.us'), 403)
  assert.equal(await call(host, '/api/dreams', token(), origin), 200)
  const friend = {sub:'friend', email:'friend@example.com'}
  assert.equal(await call(host, '/api/jobs', token(friend), undefined, invited.address.port), 200)
  assert.equal(await call(host, '/api/jobs', token({...friend, aud:['other']}), undefined, invited.address.port), 403)
  assert.equal(await call(host, '/api/dreams', token(friend), origin, invited.address.port), 200)
  assert.equal(pauses, 2)
})
