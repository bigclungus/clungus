import type { Pool } from 'pg'
import { setTimeout as sleep } from 'node:timers/promises'

export const retentionPolicy = {
  jobRunDays: 30,
  outboxDays: 30,
  discordImageDays: 180,
} as const

export interface RetentionReceipt {
  jobRuns: number
  outbox: number
  images: number
}

// Bounded, reversible cleanup. The newest run per job is always kept, and
// legacy messages, recall vectors, live events and the command ledger are
// deliberately out of scope.
export async function pruneRetention(db: Pool): Promise<RetentionReceipt> {
  const jobRuns = await db.query(`DELETE FROM clungus_job_runs r
    WHERE r.started_at < now() - ($1::int * interval '1 day')
      AND r.job_id NOT IN (SELECT j.job_id FROM clungus_jobs j WHERE j.status IN ('running','waiting'))
      AND EXISTS (SELECT 1 FROM clungus_job_runs newer WHERE newer.job_id = r.job_id
        AND (newer.started_at, newer.run_id) > (r.started_at, r.run_id))`,
    [retentionPolicy.jobRunDays])
  const outbox = await db.query(`DELETE FROM clungus_outbox
    WHERE state = 'done' AND created_at < now() - ($1::int * interval '1 day')`,
    [retentionPolicy.outboxDays])
  const images = await db.query(`DELETE FROM clungus_discord_images i USING clungus_events e
    WHERE i.room_id = e.room_id AND i.seq = e.seq
      AND e.created_at < now() - ($1::int * interval '1 day')`,
    [retentionPolicy.discordImageDays])
  return { jobRuns: jobRuns.rowCount ?? 0, outbox: outbox.rowCount ?? 0, images: images.rowCount ?? 0 }
}

export async function runRetention(db: Pool, signal: AbortSignal): Promise<void> {
  while (!signal.aborted) {
    try {
      const result = await pruneRetention(db)
      if (result.jobRuns || result.outbox || result.images)
        console.log(`Retention pruned ${result.jobRuns} job runs, ${result.outbox} outbox rows, ${result.images} images`)
    } catch (error) {
      if (!signal.aborted) console.warn('Retention cleanup deferred', error instanceof Error ? error.message : error)
    }
    await sleep(6 * 60 * 60 * 1000, undefined, { signal }).catch(() => {})
  }
}
