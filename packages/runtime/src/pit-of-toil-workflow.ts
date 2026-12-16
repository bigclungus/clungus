import {
  condition,
  continueAsNew,
  defineQuery,
  defineSignal,
  proxyActivities,
  setHandler,
  workflowInfo,
} from '@temporalio/workflow'
import {
  addPitSubmission,
  hydratePitState,
  nextPitToil,
  PIT_IDLE_INTERVAL,
  PIT_TOIL_INTERVAL,
  pitStatus,
  type PitSentenceReceipt,
  type PitSentenceRequest,
  type PitState,
  type PitStatus,
} from './pit-of-toil-core.js'

export const submitBadMessage = defineSignal<[unknown]>('submitBadMessage')
export const pitStatusQuery = defineQuery<PitStatus>('pitStatus')

const { recordPitSentence } = proxyActivities<{
  recordPitSentence(request: PitSentenceRequest): Promise<PitSentenceReceipt>
}>({
  taskQueue: 'clungus-jobs',
  startToCloseTimeout: '30 seconds',
  retry: { maximumAttempts: 3, initialInterval: '1 second', maximumInterval: '10 seconds' },
})

const maxHistoryLength = 10_000
const maxHistoryBytes = 10_000_000

function continueDue(): boolean {
  const info = workflowInfo()
  return info.continueAsNewSuggested || info.historyLength >= maxHistoryLength || info.historySize >= maxHistoryBytes
}

export async function PitOfWorkflow(saved?: PitState): Promise<void> {
  const state = hydratePitState(saved)
  setHandler(submitBadMessage, submission => {
    addPitSubmission(state, submission)
  })
  setHandler(pitStatusQuery, () => pitStatus(state))

  for (;;) {
    if (continueDue()) return continueAsNew<typeof PitOfWorkflow>(state)
    const request = nextPitToil(state)
    if (request) {
      const receipt = await recordPitSentence(request)
      state.lastSentence = receipt.line
      if (continueDue()) return continueAsNew<typeof PitOfWorkflow>(state)
      if (state.pending.length === 0) {
        await condition(
          () => state.pending.length > 0 || continueDue(),
          PIT_TOIL_INTERVAL,
        )
      }
    } else {
      await condition(
        () => state.pending.length > 0 || continueDue(),
        PIT_IDLE_INTERVAL,
      )
    }
  }
}
