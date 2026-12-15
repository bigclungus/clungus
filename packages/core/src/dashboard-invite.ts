export interface DashboardInviteRequest {
  interactionId: string
  guildId: string
  requesterId: string
  recipientId: string
  channelId: string
  expiresAt: number
  signature: string
}

export const dashboardInviteWorkflowId = (interactionId: string) => 'clungus:dashboard-invite/' + interactionId
export type DashboardInviteResult = 'sent' | 'blocked' | 'unavailable'
