import {
  ActivityFailure, ApplicationFailure, condition, continueAsNew, defineQuery, defineSignal,
  isCancellation, proxyActivities, setHandler, workflowInfo,
} from '@temporalio/workflow'
import {
  craftControl, craftProgress, craftStatus, craftUpdates, craftSteer, type CraftSteer,
  type CraftActivities, type CraftCommand, type CraftRequest, type CraftSnapshot, type CraftState,
} from './clungcraft.js'

// Retries belong to the workflow. An activity retry could repeat a physical action
// after the bot had already carried it out and the worker had lost the reply.
const options = { retry: { maximumAttempts: 1 }, heartbeatTimeout: '15 seconds' } as const
const read = proxyActivities<CraftActivities>({ ...options, startToCloseTimeout: '90 seconds' })
// The client allows up to eight 310s commands plus ten seconds of overhead.
const act = proxyActivities<CraftActivities>({ ...options, startToCloseTimeout: '45 minutes' })

interface Checkpoint {
  state?: CraftState
  view: CraftSnapshot
  limit?: number
  failures: number
  requests?: string[]
}

export async function ClungcraftWorkflow(request: CraftRequest, saved?: Checkpoint): Promise<CraftSnapshot> {
  const { mission, turns } = request
  let state = saved?.state
  let view: CraftSnapshot = saved?.view ?? {
    version: 1, runId: workflowInfo().runId, at: new Date().toISOString(), seq: 0, event: 'connecting',
    status: 'connecting', goal: mission.goal, currentGoal: mission.goal, goalSource: 'mission',
    turn: 0, model: '', actions: [], recent: [],
  }
  let failures = saved?.failures ?? 0
  let limit = saved?.limit ?? turns
  let paused = false
  let stop = false
  let executing = false
  let queuedGoal: string | undefined
  const requests = saved?.requests ?? []
  // Queries can catch up on short actions that started and finished between two polls.
  const updates = [view]
  function publish(next: CraftSnapshot) {
    if (next.runId !== view.runId || next.seq <= view.seq) return
    view = next
    updates.push(view)
    if (updates.length > 24) updates.shift()
  }
  function show(status: CraftSnapshot['status'], message?: string) {
    publish({ ...view, seq: view.seq + 1, at: new Date().toISOString(), status, event: status, message })
  }
  setHandler(defineQuery<CraftSnapshot>(craftStatus), () => queuedGoal ? { ...view, queuedGoal } : view)
  setHandler(defineSignal<[CraftSteer]>(craftSteer), change => {
    if (stop || typeof change?.goal !== 'string' || typeof change.requestId !== 'string') return
    const goal = change.goal.replace(/\s+/g, ' ').trim()
    if (!goal || goal.length > 300 || new TextEncoder().encode(goal).length > 300 ||
        !change.requestId || change.requestId.length > 192 || requests.includes(change.requestId)) return
    requests.push(change.requestId)
    if (requests.length > 64) requests.shift()
    queuedGoal = goal
  })
  setHandler(defineQuery<CraftSnapshot[], [string, number]>(craftUpdates), (runId, after) =>
    runId === view.runId ? updates.filter(event => event.seq > after) : [view])
  setHandler(defineSignal<[CraftCommand]>(craftControl), command => {
    if (command === 'stop') stop = true
    if (command === 'pause') paused = true
    if (command === 'resume' && paused) {
      paused = false
      if (turns) limit = view.turn + turns
    }
  })
  setHandler(defineSignal<[CraftSnapshot]>(craftProgress), next => {
    if (executing && next.turn === view.turn && next.status === 'acting') publish(next)
  })

  // Discard work that hasn't started. Never silently re-send a dispatched intent.
  function invalidate(uncertain: boolean) {
    if (!state) return
    if (!uncertain) delete state.memory.pending
    delete state.plan
    delete state.frame
    const actions = view.actions.map(action =>
      action.status === 'queued' || action.status === 'running'
        ? { ...action, status: uncertain ? 'unknown' as const : 'skipped' as const } : action)
    const unknown = actions.filter(action => action.status === 'unknown')
    const recent = [...unknown, ...view.recent.filter(prev =>
      !unknown.some(action => action.turn === prev.turn && action.index === prev.index))].slice(0, 12)
    view = { ...view, actions, recent }
  }

  for (let cycles = 0; ; cycles++) {
    if (queuedGoal && !stop) {
      // Apply the newest steer between batches. Preserve location knowledge,
      // life/session identity and receipts, but retire the old task's win condition.
      invalidate(!!state?.memory.pending && !state.plan)
      mission.goal = queuedGoal
      delete mission.until
      delete mission.surviveNight
      if (state) {
        delete state.complete
        const memory = state.memory
        delete memory.until
        delete memory.surviveNight
        delete memory.night
        delete memory.agenda
        Object.assign(memory, { goal: queuedGoal, step: '', stalled: 0, history: [], recent: [] })
      }
      failures = 0
      publish({ ...view, seq: view.seq + 1, at: new Date().toISOString(), event: 'steered',
        status: paused ? 'paused' : 'planning', goal: queuedGoal, currentGoal: queuedGoal, goalSource: 'mission',
        actions: [], target: undefined, surviveNight: undefined, message: undefined,
        objective: undefined, checklist: undefined })
      queuedGoal = undefined
      if (state) state.snapshot = view
    }
    if (state?.complete) return view
    if (limit && view.turn >= limit) paused = true
    if (stop || paused) {
      invalidate(!!state?.memory.pending && !state.plan)
      show(stop ? 'stopped' : 'paused')
      if (stop) return view
      await condition(() => stop || !paused || !!queuedGoal)
      if (stop) { show('stopped'); return view }
      if (queuedGoal) continue
      show('connecting')
    }
    if (cycles >= 64 || workflowInfo().continueAsNewSuggested) {
      if (state) delete state.frame
      return continueAsNew<typeof ClungcraftWorkflow>(request, { state, view, failures, limit,
        ...(requests.length ? { requests } : {}) })
    }

    let delay = 0
    try {
      if (!state?.frame || Date.now() - state.frame.seenAt > 15_000) {
        if (state) state.snapshot = view
        state = await read.craftObserve(state, mission, view)
        publish(state.snapshot)
      }
      if (state.complete || paused || stop || queuedGoal) continue
      if (!state.frame) {
        delay = 500 // respawn
      } else {
        state = await read.craftPlan(state)
        publish(state.snapshot)
        if (paused || stop || queuedGoal) continue
        if (state.plan) {
          executing = true
          state = await act.craftExecute(state)
          executing = false
          publish(state.snapshot)
        }
        failures = 0
        if (state.snapshot.status === 'retrying' || state.memory.stalled >= 3) {
          delay = Math.min(5000, Math.max(1, state.memory.stalled) * 250)
          delete state.frame
        }
      }
    } catch (error) {
      if (isCancellation(error)) throw error
      if (!(error instanceof ActivityFailure)) throw error
      const cause = error.cause
      const message = (cause?.message ?? error.message).slice(0, 220)
      invalidate(executing || !!state?.memory.pending)
      executing = false
      if (cause instanceof ApplicationFailure && cause.nonRetryable) {
        show('error', message)
        throw ApplicationFailure.nonRetryable(message, 'ClungcraftConfiguration')
      }
      show('retrying', message)
      delay = Math.min(30_000, 500 * 2 ** Math.min(failures++, 6))
    }
    if (delay && !state?.complete && (!limit || view.turn < limit)) {
      await condition(() => stop || paused || !!queuedGoal, delay)
    }
  }
}
