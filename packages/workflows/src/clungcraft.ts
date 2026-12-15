// Shared JSON contract. Minecraft, network I/O and model code stay out of the workflow sandbox.
export interface Mission {
  goal: string
  until?: { item: string; count: number }
  surviveNight?: boolean
}
export interface CraftRequest {
  mission: Mission
  turns?: number
}
export interface CraftSnapshot {
  version: 1
  runId: string
  seq: number
  at: string
  event: string
  status: 'connecting' | 'planning' | 'acting' | 'retrying' | 'completed' | 'paused' | 'stopped' | 'error'
  goal: string
  currentGoal: string
  objective?: string
  checklist?: Array<{ label: string; status: 'done' | 'active' | 'pending' | 'blocked' }>
  queuedGoal?: string
  goalSource: 'mission' | 'model' | 'action'
  surviveNight?: boolean
  turn: number
  model: string
  actions: Array<{
    turn: number; index: number; command: string; label: string
    status: 'queued' | 'running' | 'succeeded' | 'failed' | 'skipped' | 'unknown'
    error?: string
  }>
  recent: CraftSnapshot['actions']
  message?: string
  inference?: { input: number; output?: number; elapsedMs: number }
  target?: { item: string; count: number; have: number }
  world?: Record<string, unknown>
}
// The adapter owns the rest of the checkpoint. Only these fields affect orchestration.
export interface CraftState {
  memory: Mission & { turn: number; stalled: number; pending?: string; step?: string; recent?: string[]; history?: string[]; night?: unknown; agenda?: unknown }
  snapshot: CraftSnapshot
  frame?: { seenAt: number; session: string; observation: unknown }
  plan?: { lines: string[]; next?: string }
  complete?: boolean
}
export interface CraftActivities {
  craftObserve(state: CraftState | undefined, mission: Mission, previous: CraftSnapshot): Promise<CraftState>
  craftPlan(state: CraftState): Promise<CraftState>
  craftExecute(state: CraftState): Promise<CraftState>
}
export const craftStatus = 'craftStatus'
export const craftUpdates = 'craftUpdates'
export const craftControl = 'craftControl'
export const craftSteer = 'craftSteer'
export interface CraftSteer { goal: string; requestId: string }
export const craftProgress = 'craftProgress'
export type CraftCommand = 'pause' | 'resume' | 'stop'
