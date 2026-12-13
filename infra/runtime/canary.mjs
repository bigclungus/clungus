// This client is always loaded from the operator release.
import { randomUUID } from 'node:crypto'
import { Client, Connection } from '@temporalio/client'
import pg from 'pg'

const revision = process.argv[2]
if (revision !== '--dependencies' && !/^[a-f0-9]{40}$/.test(revision)) throw Error('Invalid canary revision')
const connection = await Connection.connect({address:process.env.TEMPORAL_ADDRESS,connectTimeout:'5s'})
try {
  const client = new Client({connection,namespace:process.env.TEMPORAL_NAMESPACE || 'default'})
  if (revision === '--dependencies') {
    await connection.withDeadline(Date.now()+5000,()=>connection.workflowService.describeNamespace({namespace:client.options.namespace}))
    const db = new pg.Client({connectionString:process.env.DATABASE_URL,connectionTimeoutMillis:3000,query_timeout:3000})
    try { await db.connect(); await db.query('SELECT 1') } finally { await db.end() }
  } else {
    const challenge = randomUUID()
    const results = await connection.withDeadline(Date.now()+55_000,()=>client.workflow.execute('RuntimeCanary',{
      workflowId:'runtime-canary/'+challenge,taskQueue:'clungus-chat',args:[challenge],workflowExecutionTimeout:'40s',
    }))
    if (!Array.isArray(results) || results.length !== 2 || !['chat','job'].every(role=>results.some(
      r=>r.role===role && r.challenge===challenge && r.revision===revision))) throw Error('Canary answered from the wrong release or queue')
    console.log('Canary passed for '+revision)
  }
} finally { await connection.close() }
