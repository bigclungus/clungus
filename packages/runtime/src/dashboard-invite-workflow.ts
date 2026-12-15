import { proxyActivities } from '@temporalio/workflow'
import type { DashboardInviteRequest, DashboardInviteResult } from '../../core/src/dashboard-invite.js'

const { deliverDashboardInvite } = proxyActivities<{
  deliverDashboardInvite(request: DashboardInviteRequest): Promise<DashboardInviteResult>
}>({
  taskQueue: 'clungus-discord',
  startToCloseTimeout: '45 seconds',
  scheduleToCloseTimeout: '2 minutes',
  // An interrupted delivery may already have sent a DM. Retrying issuance would mint a second bearer.
  retry: {maximumAttempts: 1},
})

export function InviteDashboardUser(request: DashboardInviteRequest): Promise<DashboardInviteResult> {
  return deliverDashboardInvite(request)
}
