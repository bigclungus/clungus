import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rmdir } from 'node:fs/promises'
import { createServer } from 'node:net'
import test from 'node:test'
import { minecraftCommandActivity, sendConsoleCommand } from '../../../dist/packages/runtime/src/clungcraft-console.js'
import { activitiesFor } from '../../../dist/packages/runtime/src/activities.js'
import { minecraftCommandTool } from '../../../dist/packages/workflows/src/tools.js'

const channel = '123456789012345678'
const thread = '123456789012345680'
const guildId = '123456789012345679'

test('chat and jobs can choose arbitrary commands without an author, source seq or live human request', async t => {
  const env = { CLUNGCRAFT_CONSOLE_ENABLED: 'true', CLUNGCRAFT_CHAT_CHANNEL_IDS: channel + ',' + thread,
    CLUNGUS_DISCORD_CHANNEL_IDS: channel }
  for (const [key, value] of Object.entries(env)) {
    const old = process.env[key]
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old })
    process.env[key] = value
  }
  const dir = await mkdtemp('/tmp/clungcraft-activity-')
  const path = dir + '/server.sock'
  const calls = []
  const server = createServer(socket => socket.once('data', line => {
    calls.push(JSON.parse(line))
    socket.end('{"sent":true,"output":"Minecraft receipt"}\n')
  }))
  t.after(async () => { await new Promise(resolve => server.close(resolve)); await rmdir(dir) })
  server.listen(path)
  await once(server, 'listening')
  const roomId = 'discord:' + thread
  const parent = {guildId, channelId:channel, parentId:null, visibility:'public'}
  const route = {...parent, channelId:thread, parentId:channel}
  const jobId = 'job-1'
  const controller = new AbortController()
  const info = {workflowExecution:{workflowId:'room:' + roomId}, attempt:1, scheduledTimestampMs:Date.now()}
  let hold = false, scopes
  const control = {async query(sql, params) {
    if (sql.includes('FROM clungus_control')) {
      scopes = params[0]
      return {rows:hold ? [{state:'stopped',scope:'global'}] : []}
    }
    assert.deepEqual(params,[roomId])
    return {rows:[{route,parent}]}
  }}
  const store = {loadRoom:async () => ({isGuild:true, events:[{kind:'job_result'}]}),
    loadJobMemory:async () => ({roomId})}
  const chat = activitiesFor('chat', store, control, {}, [], {})
  const jobs = activitiesFor('job', store, control, {}, [], {})
  const room = await chat.loadRoom(roomId)
  assert.equal(room.craftConsole, true)
  assert.equal(room.craftChat, undefined)
  assert.equal((await jobs.loadJobMemory(roomId,jobId)).craftConsole,true)
  assert.deepEqual(minecraftCommandTool.parameters.required,['command'])
  const run = minecraftCommandActivity(control, path, () => ({info,cancellationSignal:controller.signal}))
  const input = {roomId, args:{command:'/difficulty peaceful'}}
  assert.equal(await run(input), 'Minecraft receipt')
  assert.deepEqual(scopes, ['global','room:'+roomId])
  info.workflowExecution.workflowId = 'job:' + jobId
  const job = {roomId,jobId,args:{command:'execute as Clungus at @s run time query daytime'}}
  assert.equal(await run(job), 'Minecraft receipt')
  assert.deepEqual(scopes,['global','room:'+roomId,'job:'+jobId])
  const denied = async call => assert.match(await run(call), /Nothing was sent/)
  await denied(input)
  await denied({...job,args:{command:'list',roomId:'other'}})
  await denied({...job,args:{command:'list\nstop'}})
  await denied({...job,roomId:'discord:123456789012345681'})
  hold = true
  await denied(job)
  hold = false
  parent.visibility = 'private'
  await denied(job)
  parent.visibility = 'public'
  info.attempt = 2
  await denied(job)
  info.attempt = 1
  info.scheduledTimestampMs = Date.now()-10000
  await denied(job)
  info.scheduledTimestampMs = Date.now()
  delete process.env.CLUNGCRAFT_CONSOLE_ENABLED
  assert.equal((await jobs.loadJobMemory(roomId,jobId)).craftConsole,undefined)
  assert.equal((await chat.loadRoom(roomId)).craftConsole,undefined)
  await denied(job)
  process.env.CLUNGCRAFT_CONSOLE_ENABLED = 'true'
  controller.abort()
  await denied(job)
  assert.deepEqual(calls,[{command:'difficulty peaceful'},job.args])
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
