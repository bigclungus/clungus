export type FeedbackField = 'voice' | 'participation' | 'rewrite'
export interface ChatModelSource {runId:string; activityId:string; toolCallId?:string}
export type FeedbackState = Partial<Record<FeedbackField,string>>
export interface FeedbackTarget {
  guild: string
  channel: string
  message: string
  reviewer: string
  author: 'human' | 'clungus'
}
export interface FeedbackChange {
  field: FeedbackField
  value: string | null
  interaction: string
}
export interface FeedbackStore {
  historicalSelf(channel:string,message:string):Promise<boolean>
  review(target:FeedbackTarget,change?:FeedbackChange):Promise<FeedbackState>
}
