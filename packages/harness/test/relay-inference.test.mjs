import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import test from 'node:test'
import { createLocalInference } from '../../../dist/packages/harness/src/index.js'
import { InferenceConfigError } from '../../../dist/packages/harness/src/backends.js'
import { InferenceCapacityError } from '../../../dist/packages/harness/src/provider-limits.js'

const base = { url: 'http://127.0.0.1:11458/v1', model: 'Qwen4-35B-A3B', context: 1024, relayPool: 'clungcraft' }
const key = 'test-router-bearer'
const messages = [{ role: 'system', content: 'Minecraft' }, { role: 'user', content: 'GOAL Make a table' }]
const chat = { messages, max_tokens: 96, temperature: 0.1 }

function routerEnv(t) {
  const old = process.env.RELAYPOOL_API_KEY
  process.env.RELAYPOOL_API_KEY = key
  t.after(() => {
    if (old === undefined) delete process.env.RELAYPOOL_API_KEY
    else process.env.RELAYPOOL_API_KEY = old
  })
}

test('RelayPool requires explicit local endpoint, pool, exact model and bearer', t => {
  routerEnv(t)
  for (const invalid of [
    { url: 'http://remote.invalid/v1' }, { url: 'http://localhost:11458/admin' },
    { url: 'http://name@localhost/v1' }, { url: 'http://localhost/v1?secret' },
    { model: 'pool:elsewhere:qwen' }, { model: 'auto' },
    { relayPool: 'auto', model: 'auto' }, { relayPool: 'auto', model: 'pool:other:qwen' }, { relayPool: '' }, { relayPool: 'foo:bar' },
  ]) assert.throws(() => createLocalInference({ ...base, ...invalid }), InferenceConfigError)
  delete process.env.RELAYPOOL_API_KEY
  assert.throws(() => createLocalInference(base), /RELAYPOOL_API_KEY/)
  assert.doesNotThrow(() => createLocalInference({ ...base, relayPool: undefined }))
})

test('the shared inference route keeps credentials out of state and validates transport failures', async t => {
  routerEnv(t)
  let status = 200
  const requests = []
  const pending = Promise.withResolvers()
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    requests.push({ url: req.url, authorization: req.headers.authorization, body: JSON.parse(body) })
    if (status === 0) { pending.resolve(); return }
    if (status === 200) {
      res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: 'next' } }] }))
    } else {
      res.writeHead(status, { location: '/wrong', 'x-relaypool-reason': 'capacity', 'retry-after': '5' })
      res.end('Do not surface ' + key)
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.close(); server.closeAllConnections() })
  const url = 'http://127.0.0.1:' + server.address().port + '/v1'
  const worker = createLocalInference({ ...base, url })
  const balanced = createLocalInference({ ...base, url, relayPool: 'auto' })
  delete process.env.RELAYPOOL_API_KEY
  function submit(signal = AbortSignal.timeout(5000)) {
    return worker.run(signal, async (config, admitted) => {
      assert.equal(config.portable, true)
      assert.ok(!JSON.stringify(config).includes(key))
      return config.complete({ ...chat, model: 'override', grammar: 'unsafe' }, admitted)
    })
  }
  assert.equal((await submit()).choices[0].message.content, 'next')
  assert.deepEqual(requests, [{
    url: '/v1/chat/completions', authorization: 'Bearer ' + key,
    body: {
      ...chat, messages: [...messages, { role: 'assistant', content: '\n' }],
      model: 'pool:clungcraft:Qwen4-35B-A3B', stream: false, reasoning_effort: 'none',
    },
  }])
  await worker.run(AbortSignal.timeout(5000), async (config, signal) => {
    assert.equal(config.lowEffortContext,4096)
    assert.equal(config.context,1024)
    return config.complete({...chat, max_tokens:1280, reasoning_effort:'low'},signal)
  })
  const planner=requests.pop().body
  assert.equal(planner.reasoning_effort,'low')
  assert.equal(planner.max_tokens,1280)
  assert.deepEqual(planner.messages,messages)
  assert.equal(messages.length, 2)
  for (const effort of ['none', 'low']) {
    await balanced.run(AbortSignal.timeout(5000), (config, signal) =>
      config.complete({ ...chat, model: 'override', ...(effort === 'low' && { reasoning_effort: effort }) }, signal))
    const body = requests.pop().body
    assert.equal(body.model, 'pool:auto:Qwen4-35B-A3B')
    assert.equal(body.reasoning_effort, effort)
  }
  status = 401
  await assert.rejects(submit(), error => error instanceof InferenceConfigError &&
    /401/.test(error.message) && !error.message.includes(key))
  status = 307
  await assert.rejects(submit(), TypeError)
  assert.equal(requests.length, 3)
  for (status of [404, 503]) {
    await assert.rejects(submit(), error => !(error instanceof InferenceConfigError) &&
      error.message.includes('HTTP ' + status) && !error.message.includes(key))
  }
  status = 0
  const controller = new AbortController()
  const waiting = submit(controller.signal)
  await pending.promise
  controller.abort()
  await assert.rejects(waiting, { name: 'AbortError' })
  status = 429
  await assert.rejects(submit(), error => error instanceof InferenceCapacityError &&
    error.retryAfterMs === 5000 && error.reason === 'capacity')
  await assert.rejects(submit(), InferenceCapacityError)
  assert.equal(requests.length, 7)
})
