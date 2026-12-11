import { fileURLToPath } from 'node:url'
import { NativeConnection, Worker, bundleWorkflowCode } from '@temporalio/worker'
import { createInferenceScheduler } from '../../harness/src/inference.js'
import { assertAllowed } from '../../operator/src/control.js'
import { workerDeployment } from '../../operator/src/deployment.js'
import { runCommand, type CommandRequest } from '../../platform/src/commands.js'
import { activitiesFor } from './activities.js'
import { address, ids, namespace, openServices } from './services.js'

async function main() {
  const workflowBundle = await bundleWorkflowCode({ workflowsPath: fileURLToPath(new URL('./workflows.js', import.meta.url)) })
  const services = await openServices()
  let connection: NativeConnection | undefined
  try {
    connection = await NativeConnection.connect({ address })
    const common = { connection, namespace, workflowBundle, ...workerDeployment() }
    const schedule = createInferenceScheduler()
    const bind = (kind: 'chat' | 'job') =>
      activitiesFor(kind, services.store, services.control, schedule, ids('CLUNGUS_SHELL_CHANNEL_IDS'))
    const chat = await Worker.create({ ...common, taskQueue: 'clungus-chat', activities: bind('chat') })
    const jobs = await Worker.create({
      ...common, taskQueue: 'clungus-jobs',
      activities: {
        ...bind('job'),
        runCommand: async (request: CommandRequest) => {
          await assertAllowed(services.control, 'scheduled')
          return runCommand(request)
        },
      },
    })
    await Promise.all([chat.run(), jobs.run()])
  } finally {
    try { await connection?.close() } finally { await services.close() }
  }
}

main().catch(error => { console.error(error); process.exitCode = 1 })
