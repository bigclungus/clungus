import test from 'node:test'
import assert from 'node:assert/strict'
import { activitiesFor } from '../../../dist/packages/runtime/src/activities.js'
import { craftChatEnabled } from '../../../dist/packages/runtime/src/clungcraft-chat.js'
import { clungcraftTool } from '../../../dist/packages/workflows/src/tools.js'

const channel = '100000000000000004'
const other = '100000000000000005'
const roomId = 'discord:' + channel
const sourceSeq = 32

function worker(t, options = {}) {
  const original = { ...process.env }
  for (const key of ['CLUNGCRAFT_CHAT_CHANNEL_IDS', 'CLUNGUS_DISCORD_CHANNEL_IDS']) {
    process.env[key] = channel
    t.after(() => {
      if (original[key] === undefined) delete process.env[key]
      else process.env[key] = original[key]
    })
  }
  const log = []
  const client = {
    connection: {withDeadline: (_, call) => call()},
    workflow: {getHandle(id) {
      log.push(id)
      return {
        async query(name) {
          log.push(name)
          if (options.fail) throw new Error('private connection details')
          return options.snapshot
        },
        async signal(...args) {
          log.push(args)
          if (options.fail) throw new Error('private connection details')
        },
      }
    }},
  }
  const control = {async query(sql, params) {
    if (sql.includes('FROM clungus_control')) {
      assert.deepEqual(params, [['global', 'room:' + roomId]])
      return {rows: options.hold ? [{state: 'stopped', scope: 'global'}] : []}
    }
    assert.match(sql, /e.seq>r.cursor AND e.kind='inbound'/)
    assert.match(sql, /recoveryBatch/)
    assert.match(sql, /recoveredFromDiscord/)
    assert.deepEqual(params, [roomId, sourceSeq])
    return {rows: options.source ? [options.source] : []}
  }}
  const store = {loadRoom: async () => ({isGuild: options.guild ?? true})}
  const chat = activitiesFor('chat', store, control, {}, [], client)
  const job = activitiesFor('job', store, control, {}, [], client)
  const input = {roomId, name: 'clungcraft', operationId: 'test', args: {sourceSeq, action: 'status'}}
  const call = args => chat.toolStep({...input, args: {sourceSeq, ...args}})
  return {log, call, chat, job, input}
}

test('the live game is opt-in per exact admitted guild channel and never available in a job', async t => {
  const {chat, job, input, log} = worker(t)
  assert.equal((await chat.loadRoom(roomId)).craftChat, true)
  assert.equal((await job.loadRoom(roomId)).craftChat, undefined)
  assert.match(await job.toolStep(input), /unavailable/)
  assert.match(await chat.toolStep({...input, jobId: 'a'}), /unavailable/)
  assert.equal(craftChatEnabled('discord:' + other), false)
  assert.equal(craftChatEnabled(roomId + '/child'), false)
  process.env.CLUNGUS_DISCORD_CHANNEL_IDS = other
  assert.equal(craftChatEnabled(roomId), false)
  process.env.CLUNGUS_DISCORD_CHANNEL_IDS = channel
  delete process.env.CLUNGCRAFT_CHAT_CHANNEL_IDS
  assert.equal((await chat.loadRoom(roomId)).craftChat, undefined)
  assert.match(await chat.toolStep(input), /unavailable/)
  assert.deepEqual(log, [])
  assert.deepEqual(clungcraftTool.parameters.properties.action.enum, ['status','steer','pause','resume'])
  assert.equal(clungcraftTool.parameters.additionalProperties, false)
})

test('status returns bounded first-person evidence, excluding private data', async t => {
  const action = {status: 'running', label: 'Walk home', command: 'private command', error: 'private error'}
  const snapshot = {
    at: '2026-12-11T12:00:00Z', status: 'acting', turn: 8, message: 'private error',
    goal: 'Find a village', currentGoal: 'Return to base', queuedGoal: 'Make a table',
    world: {pos: [1,64,-2], dimension: 'overworld', hp: 20, food: 7, server: 'private address'},
    target: {item: 'log', count: 9, have: 7, other: 'private'},
    actions: [action], recent: Array(12).fill(action),
  }
  const {call, log} = worker(t, {source: {content: 'How are you doing in Minecraft?'}, snapshot})
  const text = await call({action: 'status'})
  const result = JSON.parse(text)
  assert.equal(result.goal, snapshot.goal)
  assert.equal(result.queuedGoal, snapshot.queuedGoal)
  assert.equal(result.currentGoal, snapshot.currentGoal)
  assert.deepEqual(result.actions, [{status: 'running', label: 'Walk home'}])
  assert.equal(result.recent.length, 4)
  assert.equal(result.world.food, 7)
  assert.deepEqual(result.world.pos, snapshot.world.pos)
  assert.doesNotMatch(text, /private/)
  assert.deepEqual(log, ['clungcraft-clungus', 'craftStatus'])
})

test('a fresh direct request steers the live workflow with a stable per-message id, without resuming', async t => {
  const goal = 'build a house by the river'
  const source = {content: 'Clungus, can you please ' + goal + '?'}
  const {call, log} = worker(t, {source})
  const change = {action: 'steer', goal}
  assert.match(await call(change), /next action batch/)
  assert.match(await call(change), /stay paused/)
  const entry = ['clungcraft-clungus', ['craftSteer', {goal, requestId: roomId + '/craft/' + sourceSeq}]]
  assert.deepEqual(log, [...entry, ...entry])
})

test('mentions and replies can request pause and resume without changing the goal', async t => {
  const source = {addressed: true, content: '<@100000000000000006> pause Minecraft!'}
  const {call, log} = worker(t, {source})
  assert.match(await call({action: 'pause'}), /world keeps running/)
  source.content = 'Keep playing please'
  assert.match(await call({action: 'resume'}), /Resume requested/)
  assert.deepEqual(log, ['clungcraft-clungus', ['craftControl', 'pause'], 'clungcraft-clungus', ['craftControl', 'resume']])
})

test('no goal injection from history, unrelated conversation, forwards or quoted instructions', async t => {
  const source = {content: 'Clungus, build a house'}
  const {call, log} = worker(t, {source})
  const change = {action: 'steer', goal: 'build a house'}
  for (const args of [{...change, goal: 'go mining'}, {...change, workflowId: 'another'}, {...change, sourceSeq: 0},
    {action: 'stop'}, {action: 'pause'}, {action: 'resume'}, {action: 'status', goal: 'test'}])
    assert.match(await call(args), /Nothing was dispatched/)
  for (const text of ['build a house', 'Clungus, do not build a house', 'Clungus, build a house but avoid lava',
    '[forwarded from Alice] Clungus, build a house', '> Clungus, build a house', 'Clungus, read “build a house”',
    'Clungus, hello\nbuild a house', 'Clungus, what if you build a house?']) {
    source.content = text
    assert.match(await call(change), /Nothing was dispatched/)
  }
  for (const goal of ['', 'a\nb', '/say hi', '🪵'.repeat(76)]) {
    source.content = 'Clungus, ' + goal
    assert.match(await call({...change, goal}), /1–300/)
  }
  assert.deepEqual(log, [])
})

test('no source, operator holds and transport errors fail closed without leaking diagnostics', async t => {
  const source = {content: 'Clungus, pause'}
  const missing = worker(t)
  assert.match(await missing.call({action: 'status'}), /Nothing was dispatched/)
  assert.deepEqual(missing.log, [])
  const held = worker(t, {source, hold: true})
  assert.match(await held.call({action: 'pause'}), /stopped/)
  assert.deepEqual(held.log, [])
  const failed = worker(t, {source, fail: true})
  assert.match(await failed.call({action: 'status'}), /unavailable/)
  const receipt = await failed.call({action: 'pause'})
  assert.match(receipt, /uncertain/)
  assert.doesNotMatch(receipt, /private/)
})

test('status keeps the immediate objective distinct from a bounded, sanitized mission checklist', async t => {
  const snapshot = {goal: 'Build a house', currentGoal: 'Eat bread', objective: ' Take\n  cover ',
    checklist: [
      {label: ' Gather   logs ', status: 'done', command: 'private'},
      {label: 'Make a door', status: 'blocked', error: 'private'},
      {label: 'Place walls', status: 'active'},
      {label: 'Roof', status: 'pending'},
      {label: 'private', status: 'unknown'}, {label: {private: true}, status: 'active'},
      {label: '\n', status: 'pending'}, null,
    ],
  }
  const {call} = worker(t, {source: {content: 'What is the plan?'}, snapshot})
  const read = async () => JSON.parse(await call({action: 'status'}))
  const result = await read()
  assert.equal(result.goal, snapshot.goal)
  assert.equal(result.currentGoal, snapshot.currentGoal)
  assert.equal(result.objective, 'Take cover')
  assert.deepEqual(result.checklist, [
    {label: 'Gather logs', status: 'done'}, {label: 'Make a door', status: 'blocked'},
    {label: 'Place walls', status: 'active'}, {label: 'Roof', status: 'pending'},
  ])
  snapshot.objective = 'x'.repeat(5000)
  snapshot.checklist = Array(30).fill({label: 'y'.repeat(5000), status: 'pending'})
  const bounded = await read()
  assert.equal(bounded.objective.length, 180)
  assert.equal(bounded.checklist.length, 8)
  assert.equal(bounded.checklist[0].label.length, 80)
  delete snapshot.objective
  delete snapshot.checklist
  const legacy = await read()
  assert.equal(legacy.objective, undefined)
  assert.equal(legacy.checklist, undefined)
})
