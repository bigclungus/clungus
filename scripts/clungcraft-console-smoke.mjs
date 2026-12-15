// Build first. Point CLUNGUS_SMOKE_TEMPORAL_ADDRESS at a disposable server,
// e.g. temporal server start-dev --headless --ip 127.0.0.1 --port 17233
// This fixture polls clungus-discord. It never contacts Discord or Minecraft.
import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { Context } from '@temporalio/activity'
import { Client, Connection } from '@temporalio/client'
import { DefaultLogger, NativeConnection, Runtime, Worker } from '@temporalio/worker'
import { conversationWorkflowId, jobWorkflowId } from '../dist/packages/workflows/src/protocol.js'

const address = process.env.CLUNGUS_SMOKE_TEMPORAL_ADDRESS
if (!address) throw Error('Set CLUNGUS_SMOKE_TEMPORAL_ADDRESS to a disposable server.')
const namespace = process.env.CLUNGUS_SMOKE_TEMPORAL_NAMESPACE || 'default'
const taskQueue = 'clungcraft-console-' + Date.now()
const roomId = 'discord:' + (BigInt(Date.now()) << 16n)
const jobId = roomId + '/1/task/1'
const chat = [
  {content:'clungus change to peaceful mode', command:'difficulty peaceful'},
  {content:'The bot finished scouting.', command:'time query daytime', notification:true},
  {content:'clungus make it rain', command:'weather rain'},
  {content:'clungus make it snow', command:'weather thunder', disabled:true},
]
const job = {content:'Check on your world independently.', command:'list'}
const turns = [], prompts = [], writes = [], states = []
const drained = Promise.withResolvers()

const activities = {
  async loadRoom() {
    const cursor = turns.length
    const row = chat[cursor]
    if (!row) drained.resolve()
    return {cursor, context:'', isGuild:true, craftChat: !!row && !row.notification,
      ...(!row?.disabled && {craftConsole:true}),
      events: row ? [{seq:cursor + 1, content:row.content, ...(row.notification
        ? {kind:'job_result', authorName:'Clungus'}
        : {kind:'inbound', authorName:'member', metadata:{addressedToClungus:true}})}] : []}
  },
  async finishTurn({text}) { turns.push(text) },
  async loadJobMemory() {
    return {roomId, firstSeq:null, throughSeq:0, recent:[], summaries:[], evidence:[], state:'{}', craftConsole:true}
  },
  async jobState({status,detail}) { states.push({status,detail}) },
  async modelStep({messages,tools,jobRoomId}) {
    const last = messages.at(-1)
    if (last.role === 'tool') return {calls:[], text:last.content}
    const row = jobRoomId ? job : chat[turns.length]
    const name = 'minecraft_command'
    const offered = tools.find(tool => tool.name === name)
    prompts.push([messages.some(m => m.content?.includes(row.content)), offered?.parameters.required])
    // Deliberately emit a forged call even in the disabled room. Merely hiding
    // the schema must not let a hallucinated tool bypass the dispatch guard.
    const id = 'fixture-' + prompts.length
    const args = {command:row.command}
    return {calls:[{id,name,args}], text:'', assistant:{
      role:'assistant', content:[{type:'toolCall',id,name,arguments:args}],
    }}
  },
}
const gateway = {
  async runMinecraftCommand(input) {
    const {workflowExecution,attempt} = Context.current().info
    writes.push([workflowExecution.workflowId, attempt, input])
    // A retryable exception after the write models an ambiguous receipt.
    if (input.args.command === 'weather rain') throw Error('Mock connection lost')
    return 'Server confirmed ' + input.args.command
  },
}

Runtime.install({logger:new DefaultLogger('ERROR')})
const native = await NativeConnection.connect({address})
const connection = await Connection.connect({address})
const client = new Client({connection,namespace})
const workers = [
  await Worker.create({connection:native, namespace, taskQueue, activities,
    workflowsPath:fileURLToPath(new URL('../dist/packages/workflows/src/workflows.js', import.meta.url))}),
  await Worker.create({connection:native, namespace, taskQueue:'clungus-discord', activities:gateway}),
]
const runs = workers.map(worker => worker.run())
let room
try {
  const chatId = conversationWorkflowId(roomId)
  room = await client.workflow.start('ConversationWorkflow', {
    workflowId:chatId, taskQueue, args:[{roomId}], workflowExecutionTimeout:'60 seconds',
  })
  await Promise.race([drained.promise, sleep(30_000, undefined, {ref:false}).then(() => {
    throw Error('Chat did not drain after ' + turns.length + ' turns')
  })])
  await client.workflow.execute('JobWorkflow', {
    workflowId:jobWorkflowId(jobId), taskQueue, workflowExecutionTimeout:'30 seconds',
    args:[{roomId,jobId,objective:job.content}],
  })
  assert.deepEqual(prompts, [...chat,job].map(row => [true, row.disabled ? undefined : ['command']]))
  assert.deepEqual(writes, [
    ...chat.filter(row => !row.disabled).map(({command}) => [chatId,1,{roomId,args:{command}}]),
    [jobWorkflowId(jobId),1,{roomId,jobId,args:{command:job.command}}],
  ])
  assert.equal(turns[0], 'Server confirmed difficulty peaceful')
  assert.equal(turns[1], 'Server confirmed time query daytime')
  assert.match(turns[2], /uncertain|unconfirmed|couldn.t confirm/i)
  assert.doesNotMatch(turns[3], /Server confirmed/)
  assert.deepEqual(states.at(-1), {status:'completed',detail:'Server confirmed list'})
  console.log('Minecraft chat, autonomous notification and job, disabled access and single-attempt dispatch passed.')
} finally {
  await room?.terminate('Minecraft console fixture finished').catch(() => {})
  for (const worker of workers) worker.shutdown()
  await Promise.all(runs)
  await native.close()
  await connection.close()
}
