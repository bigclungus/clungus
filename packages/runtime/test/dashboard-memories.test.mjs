import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { request } from 'node:http'
import test from 'node:test'
import { startDashboard } from '../../../dist/packages/runtime/src/job-studio.js'

function accessFixture(t) {
  const origin = 'https://dashboard.clung.us'
  const team = 'https://fixture.cloudflareaccess.com'
  const email = 'owner@example.com'
  const audience = 'a'.repeat(64)
  const {publicKey, privateKey} = generateKeyPairSync('rsa', {modulusLength: 2048})
  const key = {...publicKey.export({format:'jwk'}), kid: 'fixture', alg: 'RS256'}
  t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(url, team + '/cdn-cgi/access/certs')
    return Response.json({keys: [key]})
  })
  const encode = object => Buffer.from(JSON.stringify(object)).toString('base64url')
  const claims = {iss: team, aud: [audience], sub: 'owner', email, exp: Math.floor(Date.now()/1000)+600}
  const data = encode({kid: 'fixture', alg: 'RS256'})+'.'+encode(claims)
  const token = data+'.'+sign('RSA-SHA256', Buffer.from(data), privateKey).toString('base64url')
  return {origin, host: new URL(origin).host, token, webAccess: {origin, team, audience, email}}
}

function dashboardCall(port, {path, method = 'GET', host, token, mutationOrigin, body}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body)
    const req = request({hostname: '127.0.0.1', port, path, method,
      headers: {host, ...(token && {'cf-access-jwt-assertion': token}),
        ...(method === 'POST' && {'content-type': 'application/json',
          ...(mutationOrigin && {origin: mutationOrigin}), 'content-length': Buffer.byteLength(payload)})}}, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        resolve({status: res.statusCode, body: text ? JSON.parse(text) : undefined})
      })
    })
    req.on('error', reject)
    req.end(payload)
  })
}

test('dashboard memories read and mutate through the injected memory adapter', async t => {
  const access = accessFixture(t)
  const state = {
    index: '# Clungus memory index\n\n- [a.md](memory/a.md)\n',
    files: [{name: 'a.md', text: '# A\n\nfact\n'}],
    limits: {fileLimit: 1200, maxFiles: 24},
    revision: 'rev-a',
  }
  const calls = []
  const memories = async request => {
    calls.push(request)
    if (request.action === 'list') return {ok: true, ...state}
    if (request.action === 'create' && request.name === 'bad.md')
      return {ok: false, error: 'A memory file with that name already exists.'}
    return {ok: true, result: 'Saved a.md.', ...state}
  }
  const db = {query: async () => ({rows: []})}
  const temporal = {schedule: {getHandle: () => ({})}, withDeadline: async (_, callback) => callback()}
  const server = await startDashboard({db, temporal, webAccess: access.webAccess, memories}, 0)
  t.after(() => server.close())
  const {port} = server.address

  assert.equal((await dashboardCall(port, {path: '/api/memories', host: access.host})).status, 403)
  const list = await dashboardCall(port, {path: '/api/memories', host: access.host, token: access.token})
  assert.equal(list.status, 200)
  assert.equal(list.body.index, state.index)
  assert.deepEqual(list.body.files, state.files)
  assert.equal(list.body.revision, state.revision)

  const wrongOrigin = await dashboardCall(port, {path: '/api/memories', method: 'POST', host: access.host,
    token: access.token, mutationOrigin: 'https://apps.clung.us', body: {action: 'update', name: 'a.md', text: 'changed'}})
  assert.equal(wrongOrigin.status, 403)

  const updated = await dashboardCall(port, {path: '/api/memories', method: 'POST', host: access.host,
    token: access.token, mutationOrigin: access.origin, body: {action: 'update', name: 'a.md', text: 'changed'}})
  assert.equal(updated.status, 200)
  assert.equal(updated.body.result, 'Saved a.md.')
  assert.deepEqual(calls.at(-1), {action: 'update', name: 'a.md', text: 'changed'})

  const conflict = await dashboardCall(port, {path: '/api/memories', method: 'POST', host: access.host,
    token: access.token, mutationOrigin: access.origin, body: {action: 'create', name: 'bad.md', text: 'x'}})
  assert.equal(conflict.status, 400)
  assert.equal(conflict.body.error, 'A memory file with that name already exists.')

  const before = calls.length
  const invalid = await dashboardCall(port, {path: '/api/memories', method: 'POST', host: access.host,
    token: access.token, mutationOrigin: access.origin, body: {action: 'list'}})
  assert.equal(invalid.status, 400)
  assert.equal(invalid.body.error, 'Choose a memory action.')
  assert.equal(calls.length, before)
})

test('dashboard memory reads use the ManageMemories workflow on clungus-jobs', async t => {
  const access = accessFixture(t)
  const started = []
  const db = {query: async () => ({rows: []})}
  const temporal = {
    schedule: {getHandle: () => ({})},
    withDeadline: async (_, callback) => callback(),
    workflow: {
      start: async (type, options) => {
        started.push({type, options})
        return {result: async () => ({ok: true, index: '# Index\n', files: [],
          limits: {fileLimit: 1200, maxFiles: 24}, revision: 'rev'})}
      },
    },
  }
  const server = await startDashboard({db, temporal, webAccess: access.webAccess}, 0)
  t.after(() => server.close())
  const {port} = server.address
  const list = await dashboardCall(port, {path: '/api/memories', host: access.host, token: access.token})
  assert.equal(list.status, 200)
  assert.equal(list.body.index, '# Index\n')
  assert.equal(started.length, 1)
  assert.equal(started[0].type, 'ManageMemories')
  assert.equal(started[0].options.taskQueue, 'clungus-jobs')
  assert.match(started[0].options.workflowId, /^memory-manage\//)
  assert.deepEqual(started[0].options.args, [{action: 'list'}])
})
