// Build first. Use only a disposable Temporal server: this polls the Discord action queue.
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'
import { Client, Connection } from '@temporalio/client'
import { ApplicationFailure } from '@temporalio/common'
import { DefaultLogger, NativeConnection, Runtime, Worker } from '@temporalio/worker'
import { applyDiscordAction } from '../dist/packages/discord/src/actions.js'

const address = process.env.CLUNGUS_SMOKE_TEMPORAL_ADDRESS
if (!address) throw Error('Set CLUNGUS_SMOKE_TEMPORAL_ADDRESS to a disposable server.')
Runtime.install({ logger: new DefaultLogger('ERROR') })
const native = await NativeConnection.connect({ address })
const connection = await Connection.connect({ address })
const namespace = process.env.CLUNGUS_SMOKE_TEMPORAL_NAMESPACE || 'default'
const client = new Client({ connection, namespace })
const queue = 'discord-actions-' + Date.now()
const channelId = ((BigInt(Date.now()) << 16n) + BigInt(process.pid & 65535)).toString()
const route = { guildId: '123', channelId, parentId: '789' }
const origin = 'discord:'+channelId
const jobId = origin + '/job'
const writes = [], actions = [], turns = []
const updates = []
const threads = [], threadUpdates = []
const image = { roomId: origin, seq: 1, attachmentId: '42' }
const deciding = Promise.withResolvers()
const laterMessage = Promise.withResolvers()
const rest = {
  async put(url) { writes.push(url) },
  async patch(url, { body }) { writes.push([url, body]); return body },
}
let jobState
const cases = [
  ['add_reaction', { seq: 1, emoji: '👀' }],
  ['add_reaction', { messageId: '100', emoji: '<a:dance:123>', replyWithText: true }],
  ['add_reaction', { seq: 55, emoji: '👀' }],
  ['open_attachment', { seq: 1, name: 'sample.png' }],
  ['stay_silent', {}],
  ['mention'],
  ['direct reply'],
  ['DM'],
  ['job result'],
  ['mixed silence'],
  ['acknowledge_recovery', {}],
  ['send_update', { text: 'Checking the archive.' }],
  ['reply_to_message', { seq: 99, text: 'invalid target' }],
  ['answered by update'],
  ['create_thread', {seq:15,name:'Progress'}],
  ['start_job', {sourceSeq:16,objective:'Report in thread',threadName:'Work'}],
  ['delivered completion'],
  ['reply_to_message',{text:'One clear target.'}],
  ['failed relay'],
  ['duplicate failed relay'],
]
const activities = {
  async loadRoom() {
    const scenario = cases[turns.length]?.[0]
    const metadata = scenario === 'acknowledge_recovery' ? { recoveredFromDiscord: true, recoveryBatch: 'fixture' }
      : ['mention','answered by update'].includes(scenario) ? { addressedToClungus: true } : {}
    return { cursor: turns.length, context: '', isGuild: scenario !== 'DM', events: scenario ? [{
      seq: turns.length + 1, content: 'fixture', metadata, repliesToClungus: scenario === 'direct reply',
      kind: ['job result','delivered completion'].includes(scenario) ? 'job_result' : 'inbound',
      ...(scenario.endsWith('failed relay') && {kind:'job_result',sourceId:jobId,
        content:JSON.stringify({jobId,status:'completed',detail:'No schedule exists. The page has no haiku.'})}),
      ...(scenario==='duplicate failed relay' && {priorPublicUpdate:{messageId:'119',text:'No schedule exists. The page has no haiku.'}}),
      ...(scenario === 'delivered completion' && {priorPublicUpdate:{messageId:'102',text:'Published, verified 200.'}}),
    }] : [] }
  },
  async finishTurn({ cursor, text, replyToId }) {
    assert.equal(cursor, turns.length + 1)
    assert.equal(replyToId, cases[turns.length][0] === 'send_update' ? '100' : text === 'One clear target.' ? '118' : undefined)
    turns.push(text)
  },
  async resolveReplyTarget(roomId, {seq}) {
    assert.equal(roomId, origin)
    return seq === 1 ? '100' : seq === 18 ? '118' : null
  },
  async toolStep({roomId, name, operationId, args}) {
    assert.equal(roomId, origin)
    assert.ok(operationId)
    if (name === 'read_history') return 'Found it.'
    if (name === 'read_job_history') return 'Earlier Discord update confirmed the same deployment.'
    if (name === 'post_thread_update') { threadUpdates.push(args.text); return 'Update queued in the job thread.' }
    assert.equal(name, 'send_update')
    updates.push(args.text)
    return 'Update queued.'
  },
  async loadJobMemory() { return undefined },
  async loadJobContext() { return '' },
  async lookupJob() { return null },
  async jobState(input) {
    if (input.objective === 'Report in thread') assert.equal(input.threadRoomId,'discord:101')
    jobState = input.status
  },
  async modelStep({ messages, tools }) {
    const last = messages.at(-1)
    if (last.role === 'tool' && last.name === 'send_update') {
      assert.ok(tools.some(t=>t.name === 'stay_silent'))
      assert.ok(!tools.some(t=>t.name === 'send_update'))
      return toolCalls(['stay_silent',{}])
    }
    if (last.role === 'tool' && last.name === 'read_history') {
      assert.deepEqual(updates, ['Checking the archive.'])
      return toolCalls(['reply_to_message', {seq: 1, text: 'Found your message.'}])
    }
    if (last.role === 'tool' && last.name === 'read_job_history') {
      assert.ok(tools.some(t=>t.name==='stay_silent'))
      return toolCalls(['stay_silent',{}])
    }
    if (last.role === 'tool' && last.name === 'open_attachment') {
      assert.deepEqual(last.image, image)
      return { calls: [], text: 'saw pixels' }
    }
    if (last.role === 'tool') return { calls: [], text: last.isError ? last.content : 'confirmed' }
    const job = tools.some(t => t.name === 'shell')
    const [name, args] = job ? ['set_nickname', { nickname: 'clung' }] : cases[turns.length]
    const silence = tools.find(t => t.name === 'stay_silent')
    if (name.endsWith('failed relay')) throw ApplicationFailure.nonRetryable('Truncated', 'ModelOutputError')
    if (name==='delivered completion') {
      assert.ok(silence)
      assert.ok(!tools.some(t=>['reply_to_message','add_reaction','edit_persona','steer_job','start_job','stop_job'].includes(t.name)))
      assert.match(last.content,/Published, verified 200/)
      return toolCalls(['read_job_history',{jobId}])
    }
    if (['mention', 'direct reply', 'DM', 'job result'].includes(name)) {
      assert.equal(silence, undefined)
      return { calls: [], text: name + ' answered' }
    }
    if (job || name === 'acknowledge_recovery') assert.equal(silence, undefined)
    if (name === 'stay_silent') {
      assert.deepEqual(silence.parameters, { type: 'object', properties: {}, required: [], additionalProperties: false })
      assert.match(messages[0].content, /When another member answers a question/)
      deciding.resolve()
      await laterMessage.promise
    }
    if (name === 'mixed silence') {
      assert.ok(silence)
      return toolCalls(['stay_silent', {}], ['start_job', { objective: 'must not dispatch' }])
    }
    if (name === 'answered by update') return toolCalls(['send_update',{text:'Your link is ready.'}])
    assert.ok(tools.some(t => t.name === name))
    if (name === 'send_update') return toolCalls([name,args], ['read_history',{}])
    if (job) {
      assert.equal(tools.some(t=>t.name === 'send_update'),false)
      assert.ok(tools.some(t=>t.name === 'post_thread_update'))
      return toolCalls(['post_thread_update',{text:'First result'}],[name,args])
    }
    if (name === 'start_job') assert.ok(tools.find(t=>t.name===name).parameters.properties.threadName)
    return toolCalls([name, args])
  },
}
function toolCalls(...calls) {
  return {
    calls: calls.map(([name, args]) => ({ name, args, id: name })),
    assistant: { role: 'assistant', content: calls.map(([name, args]) => ({ type: 'toolCall', id: name, name, arguments: args })) },
  }
}
const gateway = {
  async createDiscordThread(input) {
    threads.push(input.name)
    return {channelId:'101',receipt:'Discord confirmed thread <#101>.'}
  },
  async performDiscordAction(action) {
    assert.equal(action.roomId, origin)
    actions.push([action.name, action.jobId])
    return applyDiscordAction(rest, route, action, async seq => seq === 1 ? '100' : undefined, async () => {}, new AbortController().signal)
  },
  async openDiscordImage({ roomId, seq, name }) {
    assert.deepEqual({ roomId, seq, name }, { roomId: origin, seq: 1, name: 'sample.png' })
    return { content: 'image opened', image }
  },
}
const workers = [
  await Worker.create({ connection: native, namespace, taskQueue: queue, activities, workflowsPath: fileURLToPath(new URL('../dist/packages/workflows/src/workflows.js', import.meta.url)) }),
  await Worker.create({ connection: native, namespace, taskQueue: 'clungus-discord', activities: gateway }),
]
const runs = workers.map(w => w.run())
let room
try {
  room = await client.workflow.start('ConversationWorkflow', { workflowId: queue + '/room', taskQueue: queue, args: [{ roomId: origin }] })
  const deadline = Date.now() + 45_000
  await Promise.race([deciding.promise, sleep(15_000, undefined, { ref: false }).then(() => { throw Error('Silence tool did not run') })])
  await room.signal('wake')
  laterMessage.resolve()
  while (turns.length < cases.length && Date.now() < deadline) await sleep(50)
  assert.equal(turns.length, cases.length)
  assert.deepEqual(turns.slice(0, 2), ['', 'confirmed'])
  assert.match(turns[2], /No Discord message matches/)
  assert.equal(turns[3], 'saw pixels')
  assert.deepEqual(turns.slice(4, 9), ['', 'mention answered', 'direct reply answered', 'DM answered', 'job result answered'])
  assert.match(turns[9], /Nothing was dispatched/)
  assert.equal(turns[10], '')
  assert.equal(turns[11], 'Found your message.')
  assert.match(turns[12], /No matching Discord message/)
  assert.equal(turns[13], '')
  assert.equal(turns[16], '')
  assert.equal(turns[17], 'One clear target.')
  assert.deepEqual(turns.slice(18),['No schedule exists. The page has no haiku.',''])
  assert.deepEqual(threads,['Progress','Work'])
  assert.equal(jobState,'running')
  await client.workflow.execute('JobWorkflow', { workflowId: queue + '/job', taskQueue: queue,
    workflowExecutionTimeout: '45 seconds', args: [{ roomId: origin, jobId, objective: 'change nickname' }] })
  assert.equal(jobState, 'completed')
  assert.deepEqual(threadUpdates,['First result'])
  assert.deepEqual(updates, ['Checking the archive.', 'Your link is ready.'])
  assert.deepEqual(actions, [...cases.slice(0, 3).map(() => ['add_reaction', undefined]), ['set_nickname', jobId]])
  assert.deepEqual(writes, [`/channels/${channelId}/messages/100/reactions/%F0%9F%91%80/@me`,
    `/channels/${channelId}/messages/100/reactions/dance%3A123/@me`, ['/guilds/123/members/@me', { nick: 'clung' }]])
  console.log('Discord reaction, nickname, image, silence, direct-address and recovery paths passed.')
} finally {
  laterMessage.resolve()
  await client.workflow.getHandle('job:'+origin+'/16/task/1').terminate('Discord action fixture finished').catch(()=>{})
  await room?.terminate()
  for (const w of workers) w.shutdown()
  await Promise.all(runs)
  await native.close()
  await connection.close()
}
