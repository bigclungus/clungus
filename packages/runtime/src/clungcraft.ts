import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { parseArgs } from 'node:util'
import { setTimeout as sleep } from 'node:timers/promises'
import { Client, Connection } from '@temporalio/client'
import { NativeConnection, Worker } from '@temporalio/worker'
import {
  craftControl, craftStatus, craftUpdates, craftSteer,
  type CraftRequest, type CraftSnapshot, type Mission,
} from '../../workflows/src/clungcraft.js'
import { craftActivities, loadCraftAdapter } from './clungcraft-activities.js'
import { address, namespace } from './temporal-config.js'

const help = `pnpm craft worker [--host HOST --username BOT --port 25565] [--context 1024] [--url URL --model ID] [--relay-pool NAME]
pnpm craft start --goal "Make a stone pickaxe" [--until stone_pickaxe=1 | --until dawn] [--turns N] [--wait]
pnpm craft status | pause | resume | stop
pnpm craft steer --goal "Build a shelter near @home"
pnpm craft overlay [--port 8765]

Use TEMPORAL_ADDRESS and TEMPORAL_NAMESPACE for Temporal. CLUNGCRAFT_BOT selects one
workflow and task queue per daemon. CLUNGCRAFT_DIR defaults to ~/dev/clungcraft.
--relay-pool or CLUNGCRAFT_RELAY_POOL selects auto or a named pool on the local
RelayPool router. Use an exact model ID with either route. Supply RELAYPOOL_API_KEY in the worker environment.`

function integer(value: string, name: string, max: number, min = 1) {
  const n = Number(value)
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new Error(name + ' must be ' + min + '..' + max)
  return n
}

function request(goal?: string, until?: string, turns?: string): CraftRequest {
  const text = goal?.replace(/\s+/g, ' ').trim()
  if (!text || Buffer.byteLength(text) > 300) throw new Error('Provide --goal with 1..300 bytes')
  const mission: Mission = { goal: text }
  if (until === 'dawn') mission.surviveNight = true
  else if (until !== undefined) {
    const match = /^([a-z][a-z0-9_]{0,63})=(\d+)$/.exec(until)
    if (!match) throw new Error('Expected --until item=count or --until dawn')
    mission.until = { item: match[1], count: integer(match[2], 'count', 2304) }
  }
  return { mission, turns: turns === undefined ? undefined : integer(turns, '--turns', Number.MAX_SAFE_INTEGER) }
}

async function overlay(client: Client, workflowId: string, port: number) {
  const handle = client.workflow.getHandle(workflowId)
  const adapter = await loadCraftAdapter()
  const stop = new AbortController()
  for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => stop.abort())
  let initial: CraftSnapshot | undefined
  while (!initial) {
    if (stop.signal.aborted) return
    try {
      initial = await client.connection.withDeadline(Date.now() + 3000, () => handle.query<CraftSnapshot>(craftStatus))
    } catch (error) {
      console.warn('Waiting for a mission', error instanceof Error ? error.message : error)
      await sleep(1000)
    }
  }
  let last: CraftSnapshot = initial
  const server = await adapter.startOverlay(port, initial)
  console.log(server.url)
  try {
    while (!stop.signal.aborted) {
      await sleep(250, undefined, { signal: stop.signal }).catch(() => {})
      if (stop.signal.aborted) break
      try {
        const { runId, seq } = last
        const frames: CraftSnapshot[] = await client.connection.withDeadline(Date.now() + 3000, () =>
          handle.query<CraftSnapshot[], [string, number]>(craftUpdates, runId, seq))
        for (const frame of frames) {
          server.publish(frame)
          last = frame
        }
      } catch (error) {
        console.warn('Waiting for the worker', error instanceof Error ? error.message : error)
        await sleep(1000)
      }
    }
  } finally {
    await server.close()
  }
}

async function main() {
  const [command, ...args] = process.argv.slice(2)
  if (!command || command === '--help' || args.includes('--help')) return console.log(help)
  const { values: v } = parseArgs({ args, options: {
    host: { type: 'string' }, username: { type: 'string' }, port: { type: 'string' },
    context: { type: 'string' }, url: { type: 'string' }, model: { type: 'string' },
    'relay-pool': { type: 'string' },
    goal: { type: 'string' }, until: { type: 'string' }, turns: { type: 'string' }, wait: { type: 'boolean' },
  } })
  const flags: Record<string, string[]> = {
    worker: ['host', 'username', 'port', 'context', 'url', 'model', 'relay-pool'],
    start: ['goal', 'turns', 'until', 'wait'], steer: ['goal'], overlay: ['port'], status: [], pause: [], resume: [], stop: [],
  }
  if (!Object.hasOwn(flags, command) || Object.keys(v).some(key => !flags[command].includes(key))) throw new Error(help)
  const bot = process.env.CLUNGCRAFT_BOT || 'default'
  if (!/^[a-zA-Z0-9_-]{1,48}$/.test(bot)) throw new Error('Invalid CLUNGCRAFT_BOT')
  const workflowId = 'clungcraft-' + bot
  const taskQueue = workflowId
  const connection = Connection.lazy({ address })
  const client = new Client({ connection, namespace })
  try {
    if (command === 'worker') {
      if (!!v.host !== !!v.username || (v.port && !v.host)) throw new Error('Use --host and --username together')
      if (bot !== 'default') process.env.CLUNGCRAFT_SOCKET ||= '/tmp/' + workflowId + '.sock'
      const relayPool = v['relay-pool'] ?? process.env.CLUNGCRAFT_RELAY_POOL
      const relay = relayPool !== undefined
      const activities = craftActivities(client, await loadCraftAdapter(), {
        relayPool,
        model: v.model ?? process.env.CLUNGCRAFT_MODEL ?? 'Qwen4-35B-A3B',
        // An existing direct llama.cpp URL must never inherit the router bearer.
        url: v.url ?? (relay ? process.env.CLUNGCRAFT_RELAY_URL ?? 'http://127.0.0.1:11458/v1'
          : process.env.CLUNGCRAFT_URL ?? 'http://127.0.0.1:18082/v1'),
        context: integer(v.context ?? '1024', '--context', 8192, 1024),
      }, v.host && v.username ? {
        host: v.host, username: v.username, port: integer(v.port ?? '25565', '--port', 65535),
      } : undefined)
      // The dedicated worker captured the bearer. Do not pass it to the bot daemon.
      delete process.env.RELAYPOOL_API_KEY
      const native = await NativeConnection.connect({ address })
      try {
        const worker = await Worker.create({
          connection: native, namespace, taskQueue, activities,
          workflowsPath: fileURLToPath(new URL('../../workflows/src/clungcraft-workflow.js', import.meta.url)),
          maxConcurrentActivityTaskExecutions: 1,
          maxHeartbeatThrottleInterval: '4 seconds',
        })
        await worker.run()
      } finally { await native.close() }
    } else if (command === 'start') {
      const handle = await client.workflow.start('ClungcraftWorkflow', {
        workflowId, taskQueue, args: [request(v.goal, v.until, v.turns)],
      })
      console.log(JSON.stringify({ workflowId, runId: handle.firstExecutionRunId }))
      if (v.wait) {
        // A turn limit parks a resumable workflow, so waiting for its result alone could hang.
        for (;;) {
          const view = await handle.query<CraftSnapshot>(craftStatus)
          if (['paused', 'completed', 'stopped', 'error'].includes(view.status)) {
            console.log(JSON.stringify(view))
            if (view.status === 'error') process.exitCode = 1
            break
          }
          await sleep(750)
        }
      }
    } else if (command === 'overlay') {
      await overlay(client, workflowId, integer(v.port ?? '8765', '--port', 65535))
    } else {
      const handle = client.workflow.getHandle(workflowId)
      if (command === 'status') console.log(JSON.stringify(await handle.query(craftStatus)))
      else if (command === 'steer') {
        const { goal } = request(v.goal).mission
        await handle.signal(craftSteer, { goal, requestId: randomUUID() })
      }
      else await handle.signal(craftControl, command)
    }
  } finally {
    await connection.close()
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
})
