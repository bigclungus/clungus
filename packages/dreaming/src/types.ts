import type { JobInput } from '../../workflows/src/protocol.js'
import type { MemoryPlan, MemoryReceipt } from '../../runtime/src/memory.js'

export interface Window { end: string; roomId: string }
export type Kind = 'memory' | 'persona' | 'follow_up' | 'research' | 'fix'
export interface Finding {
  kind: Kind
  anchor: number
  citations: number[]
  quote: string
  body: string
  replaces?: number
  retire?: boolean
}
export interface DreamReceipt {
  persona?: { text: string; expectedRevision: string; operationId: string }
  job?: JobInput
}
export interface DreamActivities {
  dreamRooms(end: string, after: string): Promise<string[]>
  dreamSnapshot(input: Window): Promise<{ through: number; receipt?: DreamReceipt }>
  dreamPage(input: Window, through: number, after: number, prior: Finding[], priorPersonaRevision?: string, deferOnCapacity?: boolean): Promise<{
    after: number; more: boolean; findings: Finding[]; personaRevision: string; deferredMs?: number
  }>
  dreamCommit(input: Window, through: number, findings: Finding[], revision: string): Promise<DreamReceipt>
  dreamEditPersona(input: Window, edit: NonNullable<DreamReceipt['persona']>): Promise<void>
  dreamMemoryReview(end: string): Promise<MemoryPlan>
  dreamMemoryCommit(plan: MemoryPlan): Promise<MemoryReceipt>
}
