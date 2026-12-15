import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { activityInfo, cancellationSignal, heartbeat } from '@temporalio/activity'
import type { Client } from '@temporalio/client'
import { ApplicationFailure } from '@temporalio/common'
import { createLocalInference, type LocalInferenceConfig, type LocalInferenceOptions } from '../../harness/src/index.js'
import { InferenceConfigError } from '../../harness/src/backends.js'
import { craftProgress, type CraftActivities, type CraftState, type CraftSnapshot, type Mission } from '../../workflows/src/clungcraft.js'

export interface BotConnection { host: string; port: number; username: string }
interface CraftAdapter {
  protocol: 1
  supportsRelayPool?: boolean
  ConfigurationError: new (message: string) => Error
  readWorld(state: CraftState | undefined, mission: Mission, previous: CraftSnapshot, model: string,
    connect: BotConnection | undefined, signal: AbortSignal): Promise<CraftState>
  planTurn(state: CraftState, config: LocalInferenceConfig, signal: AbortSignal): Promise<CraftState>
  runBatch(state: CraftState, signal: AbortSignal, publish: (event: CraftSnapshot) => void): Promise<CraftState>
  startOverlay(port: number, initial: CraftSnapshot): Promise<{
    url: string; publish(event: CraftSnapshot): void; close(): Promise<void>
  }>
}

// Only the worker/operator chooses local code, endpoints and credentials. A workflow
// request contains the mission and turn budget, never a program path or shell command.
export async function loadCraftAdapter(): Promise<CraftAdapter> {
  const dir = process.env.CLUNGCRAFT_DIR || resolve(homedir(), 'dev', 'clungcraft')
  const file = resolve(dir, 'agents/local/temporal.ts')
  const adapter = await import(pathToFileURL(file).href)
  if (adapter.protocol !== 1 || ['ConfigurationError', 'readWorld', 'planTurn', 'runBatch', 'startOverlay']
    .some(key => typeof adapter[key] !== 'function')) throw new Error('Incompatible Clungcraft adapter at ' + file)
  return adapter
}

export function craftActivities(
  client: Client, adapter: CraftAdapter, local: LocalInferenceOptions, connect?: BotConnection,
): CraftActivities {
  if (local.relayPool !== undefined && !adapter.supportsRelayPool) {
    throw new Error('Update the Clungcraft worker adapter for RelayPool support')
  }
  const scheduler = createLocalInference(local)
  async function perform(fn: (signal: AbortSignal) => Promise<CraftState>) {
    const signal = cancellationSignal()
    heartbeat()
    const timer = setInterval(() => heartbeat(), 3000)
    try {
      return await fn(signal)
    } catch (error) {
      if (error instanceof adapter.ConfigurationError || error instanceof InferenceConfigError) {
        throw ApplicationFailure.nonRetryable(error.message, 'ClungcraftConfiguration')
      }
      throw error
    } finally {
      clearInterval(timer)
    }
  }
  return {
    craftObserve: (state, mission, previous) =>
      perform(signal => adapter.readWorld(state, mission, previous, local.model, connect, signal)),
    craftPlan: state =>
      perform(signal => scheduler.run(signal, (config, admitted) => adapter.planTurn(state, config, admitted))),
    craftExecute: state => perform(async signal => {
      const { workflowId, runId } = activityInfo().workflowExecution!
      const handle = client.workflow.getHandle(workflowId, runId)
      // The final batch receipt is authoritative. Never retry an action because
      // of a missing telemetry signal. Serialize sends to preserve action order.
      let progress = Promise.resolve()
      const result = await adapter.runBatch(state, signal, snapshot => {
        const deadline = Date.now() + 1500
        progress = progress.then(() => client.connection.withDeadline(deadline,
          () => handle.signal(craftProgress, snapshot))).catch(() => {})
      })
      await progress
      return result
    }),
  }
}
