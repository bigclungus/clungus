import { readFile } from 'node:fs/promises'
import { Context } from '@temporalio/activity'
import { ApplicationFailure } from '@temporalio/common'
import type { Pool } from 'pg'
import { inferOnBackend, ModelOutputError } from '../../harness/src/index.js'
import { InferenceConfigError } from '../../harness/src/backends.js'
import { createInferenceScheduler } from '../../harness/src/inference.js'
import { assertAllowed, ControlHold } from '../../operator/src/control.js'
import { runCommand } from '../../platform/src/commands.js'
import type { Store } from '../../storage/src/index.js'
import type { Activities } from '../../workflows/src/activities.js'

const identity = 'You are Clungus, one continuing member of this Discord group. Speak in your own voice. Use actual messages when recalling past conversations. Keep replies in the current conversation.'

export function activitiesFor(
  kind: 'chat' | 'job', store: Store, control: Pool,
  schedule: ReturnType<typeof createInferenceScheduler>, shellChannels: string[],
): Activities {
  return {
    loadRoom: roomId => store.loadRoom(roomId),
    finishTurn: input => store.finishTurn(input),
    jobState: input => store.jobState(input),
    loadJobContext: (roomId, jobId) => store.loadJobContext(roomId, jobId),
    async modelStep(input) {
      const ctx = Context.current()
      const heartbeat = setInterval(() => ctx.heartbeat(), 5000)
      try {
        const persona = process.env.CLUNGUS_PERSONA_FILE
          ? await readFile(process.env.CLUNGUS_PERSONA_FILE, 'utf8') : ''
        return await schedule(kind, ctx.cancellationSignal, backend => inferOnBackend(backend, {
          ...input,
          messages: [{ role: 'system', content: [identity, persona].filter(Boolean).join('\n') }, ...input.messages],
        }, ctx.cancellationSignal))
      } catch (error) {
        if (error instanceof ModelOutputError || error instanceof InferenceConfigError)
          throw ApplicationFailure.nonRetryable(error.message, error.constructor.name)
        throw error
      } finally {
        clearInterval(heartbeat)
      }
    },
    async toolStep({ roomId, jobId, operationId, name, args }) {
      if (name === 'read_history') {
        const before = args.before
        const offset = args.offset
        if (before !== undefined && (typeof before !== 'number' || !Number.isSafeInteger(before) || before < 1))
          return 'Supply a positive integer history cursor.'
        if (offset !== undefined && (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0))
          return 'Supply a nonnegative page offset.'
        return store.readHistory(roomId, before as number | undefined, offset as number | undefined)
      }
      if (name === 'search_history' && typeof args.query === 'string')
        return store.searchHistory(roomId, args.query)
      if (name !== 'shell' || kind !== 'job' || !jobId) return 'Tool unavailable in this context.'
      if (typeof args.command !== 'string' || (args.cwd !== undefined && typeof args.cwd !== 'string'))
        return 'Supply command text and an optional working directory.'
      if (process.env.CLUNGUS_ENABLE_SHELL !== 'true') return 'Shell execution is disabled on this worker.'
      // Opt in trusted rooms explicitly. The persisted Discord route, never
      // model-generated arguments, determines whether child threads inherit it.
      const route = await control.query(
        "SELECT 1 FROM clungus_rooms WHERE room_id=$1 AND (route->>'channelId'=ANY($2) OR route->>'parentId'=ANY($2))",
        [roomId, shellChannels],
      )
      if (!route.rowCount) return 'Shell execution is disabled for this room.'
      try {
        await assertAllowed(control, roomId, jobId)
      } catch (error) {
        if (error instanceof ControlHold)
          throw ApplicationFailure.nonRetryable(error.message, error.state === 'paused' ? 'ControlPaused' : 'ControlStopped')
        throw error
      }
      const result = await runCommand({ operationId, command: args.command, cwd: args.cwd as string | undefined })
      if (result.status === 'unknown') throw new Error(result.output)
      return JSON.stringify(result)
    },
  }
}
