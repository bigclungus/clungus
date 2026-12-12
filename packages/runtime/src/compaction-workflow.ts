import { continueAsNew, isCancellation, proxyActivities, sleep, workflowInfo } from '@temporalio/workflow'
import type { createCompactionActivities } from './compaction.js'

type Activities = ReturnType<typeof createCompactionActivities>
const db = proxyActivities<Pick<Activities, 'nextCompaction' | 'saveCompaction'>>({
  startToCloseTimeout: '30 seconds', retry: { maximumAttempts: 3 },
})
const model = proxyActivities<Pick<Activities, 'summarizeRange'>>({
  startToCloseTimeout: '5 minutes', heartbeatTimeout: '30 seconds', retry: { maximumAttempts: 1 },
})

// One scanner per namespace. Each selected input, model output and commit is
// recorded separately, so a retry of the commit reuses the exact model output.
export async function CompactConversations(previous: [string, number][] = []): Promise<void> {
  const deferred = new Map(previous)
  for (let i = 0; i < 128 && !workflowInfo().continueAsNewSuggested; i++) {
    const now = Date.now()
    for (const [room, until] of deferred) if (until <= now) deferred.delete(room)
    let room: string | undefined
    try {
      if (deferred.size >= 256) { await sleep('15 seconds'); continue }
      const batch = await db.nextCompaction([...deferred.keys()])
      if (!batch) { await sleep('30 seconds'); continue }
      room = batch.roomId
      const summary = await model.summarizeRange(batch)
      if (summary) await db.saveCompaction(summary)
      else await sleep('5 seconds') // A chat or job took the inference slot.
    } catch (error) {
      if (isCancellation(error)) throw error
      // A bad source, offline model or failed database write never advances
      // the range. Other rooms can still make progress.
      if (room) deferred.set(room, Date.now() + 90_000)
      else await sleep('30 seconds')
    }
  }
  return continueAsNew<typeof CompactConversations>([...deferred])
}
