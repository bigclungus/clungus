// Run the actual app entry point with local keys, an isolated socket and a
// simulated USB host. No production identities, DNS or hardware are involved.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import test from 'node:test'
import { generateKeyPair, exportJWK, SignJWT } from 'jose'

const random = () => randomBytes(32).toString('hex')
const hash = text => createHash('sha256').update(text)

test('desktop sign-in reaches the paired host, logout ends access', {timeout: 30000}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ember-'))
  const socketPath = join(dir, 'lab.sock')
  const { publicKey, privateKey } = await generateKeyPair('RS256')
  const host = random()
  await writeFile(join(dir, 'client-id'), 'test-lab\n')
  await writeFile(join(dir, 'jwks.json'), JSON.stringify({ keys: [await exportJWK(publicKey)] }))
  await writeFile(join(dir, 'board.sha256'), hash(host).digest('hex'))
  const app = spawn(process.execPath, ['server.mjs'], {
    cwd: new URL('.', import.meta.url),
    env: { DATA_DIR: dir, SOCKET_PATH: socketPath }
  })
  t.after(async () => {
    if (app.exitCode === null && !app.signalCode) {
      const done = once(app, 'exit')
      app.kill()
      await done
    }
    await rm(dir, { recursive: true, force: true })
  })

  function call(path, token, data, method = 'POST') {
    const body = data ? JSON.stringify(data) : ''
    const headers = { 'content-length': Buffer.byteLength(body), 'content-type': 'application/json' }
    if (token) headers.authorization = 'Bearer ' + token
    return new Promise((resolve, reject) => {
      const req = request({ path, socketPath, method, headers, agent: false }, async res => {
        let text = ''
        for await (const chunk of res) text += chunk
        resolve({ status: res.statusCode, text })
      })
      req.on('error', reject)
      req.end(body)
    })
  }
  const get = (path, token) => call(path, token, null, 'GET')
  for (let i = 0; ; i++) {
    try {
      if ((await get('/healthz')).status === 204) break
    } catch (e) {
      if (i >= 200 || app.exitCode !== null) throw e
    }
    await wait(25)
  }
  assert.equal((await get('/state', host)).status, 401)
  const state = random()
  const verifier = random()
  const challenge = hash(verifier).digest('base64url')
  const login = await call('/login', null, { state, challenge })
  const nonce = new URL(JSON.parse(login.text).url).searchParams.get('nonce')
  assert.equal((await get('/callback?state=' + state + '&code=test-code')).status, 200)
  const grant = await call('/exchange', null, { state, verifier })
  assert.equal(JSON.parse(grant.text).code, 'test-code')
  const id_token = await new SignJWT({nonce, preferred_username: 'Tester'})
    .setProtectedHeader({ alg: 'RS256' }).setIssuedAt().setExpirationTime('1m')
    .setSubject('local-user').setAudience('test-lab').setIssuer('https://auth.jxh.io').sign(privateKey)
  const session = await call('/session', null, { state, verifier, id_token })
  assert.equal(session.status, 200)
  const { token } = JSON.parse(session.text)
  assert.equal((await call('/bridge/poll', token)).status, 401)
  assert.equal((await get('/state', token)).status, 503)
  const poll = call('/bridge/poll', host)
  for (let i = 0; !(await get('/')).text.includes('Connected'); i++) {
    assert.ok(i < 100)
    await wait(10)
  }
  const reserve = call('/take', token)
  const { id, user, path } = JSON.parse((await poll).text)
  assert.match(user, /^Tester #/)
  assert.equal(path, '/take')
  const body = Buffer.from('{"message":"Control granted"}').toString('base64')
  assert.equal((await call('/bridge/result', host, { id, status:200, body })).status, 204)
  assert.equal(JSON.parse((await reserve).text).message, 'Control granted')
  assert.equal((await call('/logout', token)).status, 200)
  assert.equal((await get('/state', token)).status, 401)
})
