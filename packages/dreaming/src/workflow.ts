import { ApplicationFailure, WorkflowExecutionAlreadyStartedError } from '@temporalio/common'
import {
  continueAsNew, executeChild, ParentClosePolicy, patched, proxyActivities, sleep, startChild, workflowInfo,
} from '@temporalio/workflow'
import { jobWorkflowId } from '../../workflows/src/protocol.js'
import type { DreamActivities, Finding, Window } from './types.js'

const data = proxyActivities<Omit<DreamActivities,'dreamPage'|'dreamMemoryReview'>>({
  startToCloseTimeout: '45 seconds', retry: { maximumAttempts: 5 },
})
const memoryReviewer = proxyActivities<Pick<DreamActivities,'dreamMemoryReview'>>({
  startToCloseTimeout: '8 minutes', heartbeatTimeout: '30 seconds',
  scheduleToCloseTimeout: '45 minutes',
  retry: { initialInterval: '5 seconds', maximumInterval: '2 minutes' },
})
const reviewer = proxyActivities<Pick<DreamActivities,'dreamPage'>>({
  startToCloseTimeout: '8 minutes', heartbeatTimeout: '30 seconds',
  scheduleToCloseTimeout: '45 minutes',
  retry: { initialInterval: '5 seconds', maximumInterval: '2 minutes' },
})
const interval = 6 * 60 * 60 * 1000

export async function DreamWorkflow(state?: { end: string; after: string; failed: number }): Promise<void> {
  const scheduled = workflowInfo().searchAttributes.TemporalScheduledStartTime?.[0]
  const time = scheduled instanceof Date ? scheduled.getTime() : workflowInfo().startTime.getTime()
  const end = state?.end ?? new Date(Math.floor(time / interval) * interval).toISOString()
  const rooms = await data.dreamRooms(end, state?.after ?? '')
  let failed = state?.failed ?? 0
  for (let i = 0; i < rooms.length; i += 3) {
    const result = await Promise.allSettled(rooms.slice(i,i + 3).map(roomId => executeChild(DreamRoomWorkflow, {
      workflowId: `${workflowInfo().firstExecutionRunId}/dream/${roomId}`,
      workflowExecutionTimeout: '5 hours', args: [{roomId,end}],
    })))
    failed += result.filter(r => r.status === 'rejected').length
  }
  if (rooms.length === 30) {
    await continueAsNew<typeof DreamWorkflow>({ end, after: rooms.at(-1)!, failed })
  }
  if (patched('dream-memory-files-v1')) {
    const plan = await memoryReviewer.dreamMemoryReview(end)
    await data.dreamMemoryCommit(plan)
  }
  if (failed) throw ApplicationFailure.nonRetryable(
    `${failed} room reviews failed. See child workflow histories.`, 'DreamRoomReviewFailed',
  )
}

interface Progress { through: number; after: number; findings: Finding[]; personaRevision?: string }
export async function DreamRoomWorkflow(input: Window, progress?: Progress): Promise<void> {
  const snapshot = await data.dreamSnapshot(input)
  let receipt = snapshot.receipt
  if (!receipt) {
    const through = progress?.through ?? snapshot.through
    if (!through) return
    let after = progress?.after ?? 0
    let findings = progress?.findings ?? []
    let revision = progress?.personaRevision
    for (;;) {
      const page = patched('dream-defer-on-capacity-v1')
        ? await reviewer.dreamPage(input, through, after, findings, revision, true)
        : await reviewer.dreamPage(input, through, after, findings, revision)
      if (page.deferredMs) {
        // The chat scheduler reclaimed this slot. Keep the current page and
        // draft in workflow history and retry when the endpoint is available.
        await sleep(page.deferredMs)
      } else {
        after = page.after
        findings = page.findings
        revision = page.personaRevision
        if (!page.more) {
          receipt = await data.dreamCommit(input,through,findings,page.personaRevision)
          break
        }
      }
      if (workflowInfo().continueAsNewSuggested || workflowInfo().historyLength > 1500) {
        await continueAsNew<typeof DreamRoomWorkflow>(input,{ through, after, findings, personaRevision:revision })
      }
    }
  }
  if (receipt.persona) await data.dreamEditPersona(input,receipt.persona)
  if (receipt.job) {
    try {
      await startChild('JobWorkflow', {
        workflowId: jobWorkflowId(receipt.job.jobId), taskQueue: 'clungus-jobs', args: [receipt.job],
        parentClosePolicy: ParentClosePolicy.ABANDON,
        ...(!patched('dream-job-lifetime-v1') && {workflowExecutionTimeout: '6 hours' as const}),
        workflowIdReusePolicy: 'REJECT_DUPLICATE',
      })
    } catch (error) {
      if (!(error instanceof WorkflowExecutionAlreadyStartedError)) throw error
    }
  }
}
