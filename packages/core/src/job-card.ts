export interface CardStep {
  eventId: number
  step?: number
  command: string
  outcome: string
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
  steps: CardStep[]
}

export const activeJob = (status: string) => status === 'running' || status === 'waiting'

