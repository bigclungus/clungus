#!/usr/bin/env node
import { Client, Connection } from '@temporalio/client'

const workflowId = process.env.PIT_OF_TOIL_WORKFLOW_ID || 'pit-of-toil'
const address = process.env.TEMPORAL_ADDRESS || '127.0.0.1:7233'
const namespace = process.env.TEMPORAL_NAMESPACE || 'default'

const usage = `Usage:
  node scripts/pit-of-toil.mjs submit [--from NAME] <bad message>
  node scripts/pit-of-toil.mjs status

Each submit sends a submitBadMessage signal to the running pit-of-toil workflow.
Environment: TEMPORAL_ADDRESS, TEMPORAL_NAMESPACE, PIT_OF_TOIL_WORKFLOW_ID.`

function parseSubmit(args) {
  let from = process.env.USER || 'anonymous'
  const words = []
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--from') {
      const value = args[i + 1]
      if (!value) throw new Error('Expected a name after --from.')
      from = value
      i += 1
    } else {
      words.push(args[i])
    }
  }
  const text = words.join(' ').trim()
  if (!text) throw new Error('Supply a bad message to send to the pit.')
  return { text, from }
}

async function main() {
  const [command, ...rest] = process.argv.slice(2)
  if (!command || ['-h', '--help', 'help'].includes(command)) {
    console.log(usage)
    return
  }
  const connection = await Connection.connect({ address })
  try {
    const client = new Client({ connection, namespace })
    const handle = client.workflow.getHandle(workflowId)
    if (command === 'submit') {
      const submission = parseSubmit(rest)
      await handle.signal('submitBadMessage', submission)
      console.log(`thrown into ${workflowId} from ${submission.from}: ${submission.text}`)
    } else if (command === 'status') {
      const status = await handle.query('pitStatus')
      console.log(JSON.stringify(status, null, 2))
    } else {
      throw new Error(`Unknown command "${command}".\n\n${usage}`)
    }
  } finally {
    await connection.close()
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
})
