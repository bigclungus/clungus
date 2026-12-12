// Build first. Use only a disposable Temporal server: this polls the Discord action queue.
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'
import { Client, Connection } from '@temporalio/client'
import { DefaultLogger, NativeConnection, Runtime, Worker } from '@temporalio/worker'
import { applyDiscordAction } from '../dist/packages/discord/src/actions.js'

const address = process.env.CLUNGUS_SMOKE_TEMPORAL_ADDRESS
if (!address) throw Error('Set CLUNGUS_SMOKE_TEMPORAL_ADDRESS to a disposable server.')
Runtime.install({ logger: new DefaultLogger('ERROR') })
const native = await NativeConnection.connect({ address })
const connection = await Connection.connect({ address })
const client = new Client({ connection })
const queue = 'discord-actions-' + Date.now()
const route = { guildId: '123', channelId: '456', parentId: '789' }
const origin = 'discord:456'
const jobId = origin + '/job'
const writes = [], actions = [], turns = []
const image = { roomId: origin, seq: 1, attachmentId: '42' }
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
]
const activities = {
  async loadRoom() {
    return { cursor: turns.length, context: '', events: turns.length < cases.length
      ? [{ seq: turns.length + 1, content: 'fixture' }] : [] }
  },
  async finishTurn({ text }) { turns.push(text) },
  async loadJobMemory() { return undefined },
  async loadJobContext() { return '' },
  async jobState(input) { jobState = input.status },
  async modelStep({ messages, tools }) {
    const last = messages.at(-1)
    if (last.role === 'tool' && last.name === 'open_attachment') {
      assert.deepEqual(last.image, image)
      return { calls: [], text: 'saw pixels' }
    }
    if (last.role === 'tool') return { calls: [], text: last.isError ? last.content : 'confirmed' }
    const [name, args] = tools.some(t => t.name === 'shell')
      ? ['set_nickname', { nickname: 'clung' }] : cases[turns.length]
    assert.ok(tools.some(t => t.name === name))
    return { calls: [{ name, args, id: name }], assistant: { role: 'assistant', content: [{ type: 'toolCall', id: name, name, arguments: args }] } }
  },
}
const gateway = {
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
  await Worker.create({ connection: native, taskQueue: queue, activities, workflowsPath: fileURLToPath(new URL('../dist/packages/workflows/src/workflows.js', import.meta.url)) }),
  await Worker.create({ connection: native, taskQueue: 'clungus-discord', activities: gateway }),
]
const runs = workers.map(w => w.run())
let room
try {
  room = await client.workflow.start('ConversationWorkflow', { workflowId: queue + '/room', taskQueue: queue, args: [{ roomId: origin }] })
  const deadline = Date.now() + 45_000
  while (turns.length < cases.length && Date.now() < deadline) await sleep(50)
  assert.equal(turns.length, 4)
  assert.deepEqual(turns.slice(0, 2), ['', 'confirmed'])
  assert.match(turns[2], /No Discord message matches/)
  assert.equal(turns[3], 'saw pixels')
  await client.workflow.execute('JobWorkflow', { workflowId: queue + '/job', taskQueue: queue,
    workflowExecutionTimeout: '45 seconds', args: [{ roomId: origin, jobId, objective: 'change nickname' }] })
  assert.equal(jobState, 'completed')
  assert.deepEqual(actions, [...cases.slice(0, 3).map(() => ['add_reaction', undefined]), ['set_nickname', jobId]])
  assert.deepEqual(writes, ['/channels/456/messages/100/reactions/%F0%9F%91%80/@me',
    '/channels/456/messages/100/reactions/dance%3A123/@me', ['/guilds/123/members/@me', { nick: 'clung' }]])
  console.log('Discord reaction, nickname and image-reference paths passed.')
} finally {
  await room?.terminate()
  for (const w of workers) w.shutdown()
  await Promise.all(runs)
  await native.close()
  await connection.close()
}
