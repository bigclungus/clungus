import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { NativeConnection, Worker, bundleWorkflowCode } from '@temporalio/worker'
import { Client, Connection } from '@temporalio/client'
import { dreamActivities } from '../../dreaming/src/activities.js'
import { ensureDreamSchedule, ensureHaikuSchedule } from '../../dreaming/src/schedule.js'
import { createCompactionActivities, startRoomCompaction } from './compaction.js'
import { runEmbeddingIndex } from './embedding-index.js'
import { createInferenceScheduler } from '../../harness/src/inference.js'
import { assertAllowed } from '../../operator/src/control.js'
import { workerDeployment } from '../../operator/src/deployment.js'
import { runCommand, type CommandRequest } from '../../platform/src/commands.js'
import { manageMemories, type MemoryManageRequest } from './memory.js'
import { emojiSpriteActivities } from './emoji-sprite.js'
import { pitOfToilActivities } from './pit-of-toil.js'
import { activitiesFor } from './activities.js'
import { archiveJobRuns } from './job-history.js'
import { runRetention } from './retention.js'
import { haikuActivities } from './haiku.js'
import { address, ids, namespace, openServices } from './services.js'
import { canaryProbeTaskQueue, jobsConcurrency } from './worker-limits.js'

async function registerBackgroundWork(name: string, connection: Connection, signal: AbortSignal, register: () => Promise<unknown>) {
  let delay = 2_000
  while (!signal.aborted) {
    try {
      await connection.withAbortSignal(signal, () => connection.withDeadline(Date.now() + 15_000, register))
      return
    } catch (error) {
      if (signal.aborted) return
      console.warn(`Retrying ${name} registration in ${delay / 1000}s.`, error instanceof Error ? error.message : error)
      await sleep(delay, undefined, { signal }).catch(() => {})
      delay = Math.min(delay * 2, 60_000)
    }
  }
}

export function ensurePitOfWorkflow(client: Client) {
  return client.workflow.start('PitOfWorkflow', {
    taskQueue: 'clungus-jobs',
    workflowId: 'pit-of-toil',
    workflowIdConflictPolicy: 'USE_EXISTING',
    args: [],
  })
}

async function main() {
  const workflowBundle = await bundleWorkflowCode({ workflowsPath: fileURLToPath(new URL('./workflows.js', import.meta.url)) })
  const services = await openServices({ preflight: true })
  let connection: NativeConnection | undefined
  let clientConnection: Connection | undefined
  const shutdown = new AbortController()
  const background: Promise<void>[] = []
  try {
    connection = await NativeConnection.connect({ address })
    clientConnection = Connection.lazy({address})
    const client = new Client({connection:clientConnection, namespace})
    const common = { connection, namespace, workflowBundle, ...workerDeployment() }
    const schedule = createInferenceScheduler()
    const probe = (role: 'chat' | 'job') => async (challenge:string) => {
      await services.control.query('SELECT 1')
      return {challenge,revision:readFileSync('REVISION','utf8').trim(),role}
    }
    const bind = (kind: 'chat' | 'job') => ({
      ...activitiesFor(kind, services.store, services.control, schedule, ids('CLUNGUS_SHELL_CHANNEL_IDS'),client),
      runtimeProbe: probe(kind),
    })
    const chat = await Worker.create({ ...common, taskQueue: 'clungus-chat', activities: bind('chat') })
    const jobs = await Worker.create({
      ...common, taskQueue: 'clungus-jobs', ...jobsConcurrency,
      activities: {
        ...bind('job'),
        ...haikuActivities(services.control,schedule),
        ...createCompactionActivities(services.store, schedule),
        ...dreamActivities(services.control, ids('CLUNGUS_DISCORD_CHANNEL_IDS'), schedule),
        ...emojiSpriteActivities(),
        ...pitOfToilActivities(),
        manageMemories: async (request: MemoryManageRequest) => manageMemories(request),
        runCommand: async (request: CommandRequest) => {
          await assertAllowed(services.control, 'scheduled')
          return runCommand(request)
        },
      },
    })
    const probeWorker = await Worker.create({
      connection, namespace, ...workerDeployment(), taskQueue: canaryProbeTaskQueue,
      activities: { runtimeProbe: probe('job') },
      maxConcurrentActivityTaskExecutions: 2,
    })
    background.push(
      archiveJobRuns(client,services.control,shutdown.signal),
      runRetention(services.control,shutdown.signal),
      registerBackgroundWork('dream schedule', clientConnection, shutdown.signal, () => ensureDreamSchedule(client)),
      registerBackgroundWork('haiku schedule', clientConnection, shutdown.signal, () => ensureHaikuSchedule(client)),
      registerBackgroundWork('conversation compaction', clientConnection, shutdown.signal, () => startRoomCompaction(client)),
      registerBackgroundWork('pit of toil', clientConnection, shutdown.signal, () => ensurePitOfWorkflow(client)),
      runEmbeddingIndex(services.control, shutdown.signal),
    )
    await Promise.all([chat.run(), jobs.run(), probeWorker.run()])
  } finally {
    shutdown.abort()
    await Promise.allSettled(background)
    try { await clientConnection?.close() } finally {
      try { await connection?.close() } finally { await services.close() }
    }
  }
}

main().catch(error => { console.error(error); process.exitCode = 1 })
