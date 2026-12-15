import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rmdir } from 'node:fs/promises'
import { createServer } from 'node:net'
import test from 'node:test'
import { craftConsoleConfig, sendConsoleCommand } from '../../../dist/packages/runtime/src/clungcraft-console.js'

const channel = '123456789012345678'
const env = { CLUNGCRAFT_CONSOLE_CHANNEL_IDS: channel, CLUNGCRAFT_CONSOLE_GUILD: '123456789012345679',
  CLUNGCRAFT_CONSOLE_OWNER: '123456789012345680' }

test('console access needs its own explicit settings and live control check', async () => {
  const calls = []
  const check = async room => { calls.push(room) }
  const send = async command => { calls.push(command); return 'ok' }
  assert.equal(craftConsoleConfig({CLUNGCRAFT_WATCH_CHANNEL_IDS:channel}, check), undefined)
  for (const key of Object.keys(env)) {
    assert.throws(() => craftConsoleConfig({...env,[key]:''}, check))
    assert.throws(() => craftConsoleConfig({...env,[key]:'*'}, check))
  }
  const blocked = craftConsoleConfig(env, async () => { throw Error('offline') }, send)
  assert.match(await blocked.send(channel, 'list'), /Nothing was sent/)
  const cfg = craftConsoleConfig(env, check, send)
  assert.match(await cfg.send('123456789012345681', 'list'), /Nothing was sent/)
  assert.deepEqual(calls, [])
  assert.equal(await cfg.send(channel, 'list'), 'ok')
  assert.deepEqual(calls, ['discord:' + channel, 'list'])
})

test('console writes once, preserves arguments, and distinguishes a lost result from a refusal', async t => {
  const dir = await mkdtemp('/tmp/clungcraft-test-')
  const path = dir + '/server.sock'
  const commands = []
  const server = createServer(socket => {
    let line = ''
    socket.setEncoding('utf8')
    socket.on('data', chunk => {
      line += chunk
      if (!line.endsWith('\n')) return
      commands.push(JSON.parse(line))
      switch (commands.length) {
        case 1: socket.write('{"sent":true,'); socket.end('"output":"世界"}\n'); break
        case 2: socket.end('{"sent":false,"error":"private server error"}\n'); break
        case 3: socket.end(); break
        case 4: socket.end('{"sent":true,"output":""}\n'); break
        default: socket.end('corrupt receipt\n')
      }
    })
  })
  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    await rmdir(dir)
  })
  server.listen(path)
  await once(server, 'listening')
  const command = 'execute as Clungus run tellraw @s {"text":"hello 世界"}'
  for (const bad of ['   ', 'time query daytime\rstop', 'list\nsave-all', 'a'.repeat(4001)])
    assert.match(await sendConsoleCommand(bad, path), /Invalid/)
  assert.equal(await sendConsoleCommand(command, path), '世界')
  assert.deepEqual(commands, [{command}])
  assert.match(await sendConsoleCommand('list', path), /declined/)
  assert.match(await sendConsoleCommand('list', path), /uncertain/)
  assert.match(await sendConsoleCommand('list', path), /No console output/)
  assert.match(await sendConsoleCommand('list', path), /uncertain/)
  assert.match(await sendConsoleCommand('list', path + '.missing'), /Nothing was sent/)
  assert.equal(commands.length, 5)
})
