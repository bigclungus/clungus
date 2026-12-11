import { Client, Connection } from '@temporalio/client'
import { Pool, type PoolClient } from 'pg'
import { jobWorkflowId } from '../../workflows/src/protocol.js'
import { initControl } from './control.js'

const usage = `Clungus operator
  operator init
  operator status [global | room ROOM_ID | job JOB_ID]
  operator pause  global | room ROOM_ID | job JOB_ID
  operator resume global | room ROOM_ID | job JOB_ID
  operator stop   job JOB_ID
  operator release record IMMUTABLE_REVISION WORKER_BUILD_ID
  operator release list

Environment: DATABASE_URL, TEMPORAL_ADDRESS, TEMPORAL_NAMESPACE.
Scope IDs are literal Clungus IDs. Global and room holds gate new effects.
Job pause and resume also signal Temporal. Stopping a job is permanent.
Status shows holds, up to 50 recently updated jobs and outstanding deliveries.
Release records identify externally retained, verified builds.`

type Target = { kind: 'global' } | { kind: 'room' | 'job'; id: string }
type Action = 'pause' | 'resume' | 'stop'

function targetOf(args: string[]): Target {
  const [kind, id] = args
  if (args.length === 1 && kind === 'global') return { kind }
  if (args.length === 2 && (kind === 'room' || kind === 'job') && id?.trim()) return { kind, id }
  throw new Error('Expected global, room ROOM_ID or job JOB_ID')
}

function keyOf(target: Target): string {
  return target.kind === 'global' ? 'global' : `${target.kind}:${target.id}`
}

async function changeWorkflow(jobId: string, action: Action): Promise<void> {
  const connection = await Connection.connect({ address: process.env.TEMPORAL_ADDRESS || 'localhost:7233' })
  try {
    const client = new Client({ connection, namespace: process.env.TEMPORAL_NAMESPACE || 'default' })
    const job = client.workflow.getHandle(jobWorkflowId(jobId))
    if (action === 'stop') {
      // Re-applying a stop after its cancellation completed is a successful no-op.
      if ((await job.describe()).status.name === 'RUNNING') await job.cancel()
    } else {
      await job.signal(action === 'pause' ? 'pauseJob' : 'resumeJob')
    }
  } finally {
    await connection.close()
  }
}

async function putHold(db: PoolClient, scope: string, state: 'paused' | 'stopped'): Promise<void> {
  await db.query(
    `INSERT INTO clungus_control(scope, state) VALUES ($1, $2)
     ON CONFLICT (scope) DO UPDATE SET state = excluded.state, updated_at = now()
     WHERE clungus_control.state <> 'stopped'`,
    [scope, state],
  )
}

async function change(pool: Pool, target: Target, action: Action): Promise<void> {
  if (action === 'stop' && target.kind !== 'job') throw new Error('stop requires one explicit job ID')
  const scope = keyOf(target)
  const db = await pool.connect()
  // Use a dedicated session so distinct operator hosts serialize changes to this target.
  // A broken connection releases this lock without undoing an acknowledged hold.
  try {
    await db.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [scope])
    const hold = await db.query<{ state: string }>('SELECT state FROM clungus_control WHERE scope = $1', [scope])
    if (hold.rows[0]?.state === 'stopped' && action !== 'stop') {
      throw new Error(`${scope} is permanently stopped`)
    }
    if (action !== 'resume') {
      await putHold(db, scope, action === 'stop' ? 'stopped' : 'paused')
    }
    if (target.kind === 'job') {
      try {
        await changeWorkflow(target.id, action)
      } catch (error) {
        const reason = error instanceof Error ? error.message : 'Temporal request failed'
        throw new Error(`Temporal did not confirm ${action} for ${scope}. Check status, then retry. ${reason}`)
      }
    }
    if (action === 'resume') await db.query('DELETE FROM clungus_control WHERE scope = $1', [scope])
    console.log(`${action} applied to ${scope}`)
  } finally {
    // Discard the session to release any advisory lock even after an uncertain SQL result.
    db.release(true)
  }
}

async function status(pool: Pool, target: Target): Promise<void> {
  const room = target.kind === 'room' ? target.id : null
  const job = target.kind === 'job' ? target.id : null
  const tables = (await pool.query(`
    SELECT to_regclass('clungus_jobs') AS jobs, to_regclass('clungus_outbox') AS outbox`)).rows[0]
  const jobs = tables.jobs ? (await pool.query(
    `SELECT room_id, job_id, status, updated_at FROM clungus_jobs
     WHERE ($1::text IS NULL OR room_id = $1) AND ($2::text IS NULL OR job_id = $2)
     ORDER BY updated_at DESC, room_id, job_id LIMIT 50`, [room, job],
  )).rows : null
  const scopes = new Set(['global', keyOf(target)])
  for (const row of jobs ?? []) {
    scopes.add(`room:${row.room_id}`)
    scopes.add(`job:${row.job_id}`)
  }
  const holds = await pool.query(
    `SELECT scope, state, updated_at FROM clungus_control
     WHERE $1::boolean OR scope = ANY($2::text[]) ORDER BY scope`,
    [target.kind === 'global', [...scopes]],
  )
  const deliveries = target.kind === 'job' || !tables.outbox ? null : (await pool.query(
    `SELECT kind, state, COUNT(*)::text AS count FROM clungus_outbox
     WHERE state <> 'done' AND ($1::text IS NULL OR room_id = $1) GROUP BY kind, state ORDER BY kind, state`,
    [room],
  )).rows
  console.log(JSON.stringify({ holds: holds.rows, jobs, deliveries }, null, 2))
}

async function release(pool: Pool, args: string[]): Promise<void> {
  if (args.length === 3 && args[0] === 'record' && args[1]?.trim() && args[2]?.trim()) {
    await pool.query('INSERT INTO clungus_release_history(revision, worker_build_id) VALUES ($1, $2)', args.slice(1))
    console.log('Verified release recorded')
  } else if (args.length === 1 && args[0] === 'list') {
    const result = await pool.query('SELECT * FROM clungus_release_history ORDER BY id DESC LIMIT 20')
    console.log(JSON.stringify(result.rows, null, 2))
  } else {
    throw new Error('Expected release list or release record IMMUTABLE_REVISION WORKER_BUILD_ID')
  }
}

async function main(args: string[]): Promise<void> {
  const [command, ...rest] = args
  if (command === undefined || ['-h', '--help', 'help'].includes(command)) {
    console.log(usage)
    return
  }
  const connectionString = process.env.DATABASE_URL
  if (!connectionString) throw new Error('Set DATABASE_URL to the Clungus operator database connection')
  const pool = new Pool({ connectionString, connectionTimeoutMillis: 10_000 })
  try {
    if (command === 'init' && rest.length === 0) await initControl(pool, true)
    else if (command === 'release') await release(pool, rest)
    else if (command === 'status') await status(pool, rest.length ? targetOf(rest) : { kind: 'global' })
    else if (command === 'pause' || command === 'resume' || command === 'stop') {
      await change(pool, targetOf(rest), command)
    } else throw new Error('Unknown command or unexpected arguments. Run operator --help')
  } finally {
    await pool.end()
  }
}

main(process.argv.slice(2)).catch((error: unknown) => {
  const message = error instanceof Error ? error.message : 'Operator command failed'
  console.error(message)
  process.exitCode = 1
})
