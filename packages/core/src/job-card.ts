export interface CardStep {
  eventId: number
  step?: number
  command: string
  outcome: string
  kind?: 'inference' | 'tool'
  startedAt?: string
  elapsedMs?: number
  model?: string
  inputTokens?: number
  outputTokens?: number
  outputBytes?: number
  exitCode?: number
}

export interface CardHistory {
  runId: string
  previousRun?: string
  older?: number
  current?: string
  steps: CardStep[]
}

export interface CardView {
  id: string
  objective: string
  status: string
  phase: string
  updatedAt?: number
  steps: CardStep[]
}

export const activeJob = (status: string) => status === 'running' || status === 'waiting'

export const foregroundHandoffSuffix = '^/[1-9][0-9]*/foreground$'
const handoffPattern = new RegExp(foregroundHandoffSuffix)
export const isForegroundHandoff = (roomId:string, jobId:string) =>
  jobId.startsWith(roomId) && handoffPattern.test(jobId.slice(roomId.length))
