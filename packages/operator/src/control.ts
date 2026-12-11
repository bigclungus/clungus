import type { Pool } from 'pg'

export async function initControl(pool: Pool, includeReleaseHistory = false): Promise<void> {
  const db = await pool.connect()
  try {
    await db.query('BEGIN')
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended('clungus:control-schema', 0))")
    const existing = await db.query("SELECT to_regclass('clungus_control') AS oid")
    if (!existing.rows[0].oid) {
      await db.query(`
        CREATE TABLE clungus_control (
          scope text PRIMARY KEY,
          state text NOT NULL CHECK (state IN ('paused', 'stopped')),
          updated_at timestamptz NOT NULL DEFAULT now()
        )`)
    }
    if (includeReleaseHistory) {
      await db.query(`CREATE TABLE IF NOT EXISTS clungus_release_history (
        id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        revision text NOT NULL,
        worker_build_id text NOT NULL,
        recorded_at timestamptz NOT NULL DEFAULT now()
      )`)
    }
    await db.query('COMMIT')
  } catch (error) {
    await db.query('ROLLBACK')
    throw error
  } finally {
    db.release()
  }
}

export class ControlHold extends Error {
  constructor(readonly scope: string, readonly state: 'paused' | 'stopped') {
    super(`Clungus ${scope} is ${state}`)
    this.name = 'ControlHold'
  }
}

/** Check immediately before dispatch. An unavailable control database fails closed. */
export async function assertAllowed(pool: Pool, roomId: string, jobId?: string): Promise<void> {
  const scopes = ['global', `room:${roomId}`]
  if (jobId !== undefined) scopes.push(`job:${jobId}`)
  const holds = await pool.query<{ scope: string; state: 'paused' | 'stopped' }>(
    `SELECT scope, state FROM clungus_control WHERE scope = ANY($1::text[])
     ORDER BY state = 'stopped' DESC, scope LIMIT 1`,
    [scopes],
  )
  const hold = holds.rows[0]
  if (hold) throw new ControlHold(hold.scope, hold.state)
}
