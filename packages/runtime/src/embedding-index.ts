import { setTimeout as sleep } from 'node:timers/promises'
import type { Pool } from 'pg'
import { indexSemanticBatch } from '../../storage/src/semantic.js'

export async function runEmbeddingIndex(db: Pool, signal: AbortSignal): Promise<void> {
  while (!signal.aborted) {
    let count = 0
    try {
      count = await indexSemanticBatch(db)
      if (!signal.aborted) count += await indexSemanticBatch(db, true)
    } catch (error) {
      console.error('Could not index memory for semantic recall', error)
    }
    await sleep(count ? 100 : 15_000, undefined, { signal }).catch(() => {})
  }
}
