// Read real histories and replay the candidate workflow bundle without polling a task queue.
import { fileURLToPath } from 'node:url'
import { Client, Connection } from '@temporalio/client'
import { bundleWorkflowCode, DefaultLogger, Runtime, Worker } from '@temporalio/worker'

const address = process.env.CLUNGUS_REPLAY_TEMPORAL_ADDRESS
if (!address) throw new Error('Set CLUNGUS_REPLAY_TEMPORAL_ADDRESS to the history source.')
const logger = new DefaultLogger('WARN')
Runtime.install({logger})
const workflowBundle = await bundleWorkflowCode({
  workflowsPath:fileURLToPath(new URL('../dist/packages/runtime/src/workflows.js',import.meta.url)), logger
})
const connection = await Connection.connect({address})
const {workflow} = new Client({connection, namespace:process.env.TEMPORAL_NAMESPACE || 'default'})
async function* histories() {
  const ids = process.argv.slice(2)
  if (ids.length) {
    for (const workflowId of ids) yield {workflowId,history:await workflow.getHandle(workflowId).fetchHistory()}
    return
  }
  // Include open and closed examples, plus a job at the boundary between two runs.
  for (const type of ['ConversationWorkflow','JobWorkflow','DreamRoomWorkflow','CompactConversations']) {
    const statuses = type === 'JobWorkflow' ? ['Running','Completed','Failed','ContinuedAsNew'] : ['Running','Completed']
    for (const status of statuses) {
      const query = `WorkflowType = '${type}' AND ExecutionStatus = '${status}'`
      for await (const run of workflow.list({query,pageSize:1})) {
        yield {workflowId:run.workflowId,history:await workflow.getHandle(run.workflowId,run.runId).fetchHistory()}
        break
      }
    }
  }
}
try {
  let passed = 0, failed = 0
  for await (const result of Worker.runReplayHistories({workflowBundle},histories())) {
    if (result.error) {
      failed++
      console.error(result.workflowId,result.runId,result.error.message)
    } else {
      passed++
      console.log('Replayed',result.workflowId,result.runId)
    }
  }
  if (failed || !passed) throw Error(`Replay checked ${passed+failed} runs with ${failed} failures.`)
} finally { await connection.close() }
