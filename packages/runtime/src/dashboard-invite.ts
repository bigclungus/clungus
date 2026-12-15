import { createHmac, timingSafeEqual } from 'node:crypto'
import { Context } from '@temporalio/activity'
import { dashboardInviteWorkflowId, type DashboardInviteRequest, type DashboardInviteResult } from '../../core/src/dashboard-invite.js'

const identity = 'https://id.clung.us'
const nonce = /^[1-9]\d{16,19}$/
type Unsigned = Omit<DashboardInviteRequest, 'signature'>
export type InviteTarget = Omit<Unsigned, 'expiresAt'>
export type InviteConfig = {guildId: string; ownerId: string; groupId: string; clientId: string; clientSecret: string}

function signature(request: Unsigned, key: string) {
  const {interactionId, guildId, requesterId, recipientId, channelId, expiresAt} = request
  return createHmac('sha256', key).update(JSON.stringify([
    'dashboard-invite-v1', interactionId, guildId, requesterId, recipientId, channelId, expiresAt,
  ])).digest()
}

export function signDashboardInvite(target: InviteTarget, key: string): DashboardInviteRequest {
  const request = {...target, expiresAt: Date.now() + 2 * 60_000}
  return {...request, signature: signature(request, key).toString('hex')}
}

export function inviteConfig(env: NodeJS.ProcessEnv): InviteConfig | undefined {
  const guildId = env.CLUNGUS_DASHBOARD_INVITE_GUILD
  const ownerId = env.CLUNGUS_DASHBOARD_INVITE_OWNER
  const groupId = env.CLUNGUS_DASHBOARD_INVITE_GROUP
  const clientId = env.CLUNGUS_DASHBOARD_INVITE_CLIENT
  const clientSecret = env.CLUNGUS_DASHBOARD_INVITE_SECRET
  if (!guildId && !ownerId && !groupId && !clientId && !clientSecret) return
  if (!guildId || !ownerId || !groupId || !clientId || !clientSecret ||
      !nonce.test(guildId) || !nonce.test(ownerId) || !/^[0-9a-f-]{36}$/.test(groupId) ||
      !/^[a-z0-9-]{2,100}$/.test(clientId) || clientSecret.length < 16) {
    throw Error('Invalid dashboard invitation settings.')
  }
  return {guildId, ownerId, groupId, clientId, clientSecret}
}

export function dashboardInviteActivity(config: InviteConfig, key: string, discord: {
  prepare(guildId: string, recipientId: string, signal: AbortSignal): Promise<undefined | ((url: string, interactionId: string) => Promise<boolean>)>
}, check: (roomId: string) => Promise<void>) {
  return async (input: DashboardInviteRequest): Promise<DashboardInviteResult> => {
    const ctx = Context.current()
    if (input.guildId !== config.guildId || input.requesterId !== config.ownerId ||
        ![input.interactionId, input.recipientId, input.channelId].every(x => nonce.test(x)) ||
        !Number.isSafeInteger(input.expiresAt) || input.expiresAt <= Date.now() ||
        ctx.info.workflowExecution?.workflowId !== dashboardInviteWorkflowId(input.interactionId) ||
        !/^[a-f0-9]{64}$/.test(input.signature) ||
        !timingSafeEqual(signature(input, key), Buffer.from(input.signature, 'hex'))) return 'unavailable'

    const request = (path: string, init: RequestInit, respectCancellation = true) => fetch(identity + path, {
      ...init, redirect:'error', signal: respectCancellation
        ? AbortSignal.any([ctx.cancellationSignal, AbortSignal.timeout(8000)]) : AbortSignal.timeout(5000),
    })
    let issued: {id: string; token: string} | undefined
    let authorization: string | undefined
    let deliveryAttempted = false
    async function revoke() {
      if (issued && authorization) await request('/api/admin/signup-tokens/' + encodeURIComponent(issued.id),
        {method:'DELETE', headers:{authorization}}, false).catch(() => {})
    }

    try {
      await check('discord:' + input.channelId)
      const signal = AbortSignal.any([ctx.cancellationSignal, AbortSignal.timeout(32_000)])
      const dm = await discord.prepare(input.guildId, input.recipientId, signal)
      if (!dm) return 'blocked'
      const credentials = new URLSearchParams({
        grant_type:'client_credentials', client_id:config.clientId, client_secret:config.clientSecret,
        resource:identity + '/api', scope:'users:invite',
      })
      const grant = await request('/api/oidc/token', {method:'POST', body:credentials})
      if (!grant.ok) return 'unavailable'
      const {access_token: bearer} = await grant.json() as {access_token?: string}
      if (!bearer) return 'unavailable'
      authorization = 'Bearer ' + bearer
      const response = await request('/api/admin/signup-tokens', {
        method:'POST', headers:{authorization, 'content-type':'application/json'},
        body:JSON.stringify({ttl:'24h', usageLimit:1, userGroupIds:[config.groupId]}),
      })
      if (response.status !== 201) return 'unavailable'
      const signup = await response.json() as {id?: string; token?: string; usageLimit?: number; userGroups?: {id:string}[]}
      if (!signup.id || !signup.token) return 'unavailable'
      issued = {id:signup.id, token:signup.token}
      if (signup.usageLimit !== 1 || signup.userGroups?.length !== 1 || signup.userGroups[0]?.id !== config.groupId) {
        await revoke()
        return 'unavailable'
      }
      ctx.cancellationSignal.throwIfAborted()
      await check('discord:' + input.channelId)
      const url = new URL('/st/' + encodeURIComponent(issued.token), identity)
      deliveryAttempted = true
      if (await dm(url.href, input.interactionId)) return 'sent'
      await revoke()
      return 'blocked'
    } catch {
      // A transport failure during send can be ambiguous. Leave a possibly delivered link valid.
      if (!deliveryAttempted) await revoke()
      return 'unavailable'
    }
  }
}
