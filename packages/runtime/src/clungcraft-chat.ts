import type { Client } from '@temporalio/client'
import type { Pool } from 'pg'
import type { Route } from '../../core/src/types.js'
import { assertAllowed, ControlHold } from '../../operator/src/control.js'
import { ids } from './services.js'
import { craftAgenda } from './clungcraft-agenda.js'

function optedIn(roomId: string): boolean {
  const channel = /^discord:([1-9]\d{14,19})$/.exec(roomId)?.[1]
  return !!channel && ids('CLUNGCRAFT_CHAT_CHANNEL_IDS').includes(channel)
}

export function craftChatEnabled(roomId: string): boolean {
  return optedIn(roomId) && ids('CLUNGUS_DISCORD_CHANNEL_IDS').includes(roomId.slice(8))
}

// A thread must be opted in separately. Re-read the recorded routes at
// dispatch so changed visibility or channel admission revokes an offered tool.
interface Routes { route: Route; parent: Route | null }
const parentJoin = `LEFT JOIN clungus_rooms p ON p.room_id='discord:' || (r.route->>'parentId')`
function permitted(roomId: string, {route, parent}: Routes): boolean {
  if (!route?.guildId || roomId !== 'discord:' + route.channelId || !optedIn(roomId)) return false
  if (route.parentId === null) return route.visibility !== 'private' && craftChatEnabled(roomId)
  return route.visibility === 'public' && !!parent && parent.visibility === 'public' &&
    parent.guildId === route.guildId && parent.channelId === route.parentId && parent.parentId === null &&
    craftChatEnabled('discord:' + parent.channelId)
}

export async function craftChatAvailable(control: Pool, roomId: string): Promise<boolean> {
  if (!optedIn(roomId)) return false
  const row = (await control.query<Routes>(`SELECT r.route, p.route AS parent FROM clungus_rooms r
    ${parentJoin} WHERE r.room_id=$1`, [roomId])).rows[0]
  return !!row && permitted(roomId, row)
}

interface Source extends Routes { content: string; addressed: boolean }
const sourceQuery = `SELECT r.route, p.route AS parent, e.content, (e.metadata->>'addressedToClungus' = 'true' OR EXISTS (
    SELECT 1 FROM clungus_events prior WHERE prior.room_id=e.room_id AND prior.kind='delivered'
    AND prior.metadata->>'messageId'=e.metadata->>'replyToId')) AS addressed
  FROM clungus_events e JOIN clungus_rooms r USING(room_id)
  ${parentJoin}
  WHERE e.room_id=$1 AND e.seq=$2 AND e.seq>r.cursor AND e.kind='inbound'
    AND e.room_id='discord:' || (r.route->>'channelId') AND NULLIF(r.route->>'guildId','') IS NOT NULL
    AND e.metadata->>'authorId' IS NOT NULL AND e.metadata->>'recoveryBatch' IS NULL
    AND e.metadata->>'recoveredFromDiscord' IS DISTINCT FROM 'true'
    AND e.metadata->>'recoveryContextOnly' IS DISTINCT FROM 'true'`

// Only a direct, original message can change the game. A retrieved passage,
// attachment, quoted instruction or forwarded Discord message cannot supply a goal.
function requestedChange(source: Source, action: string, goal?: string) {
  const text = source.content.trim()
  if (/[\r\n\x60"“”]|^>|\[forwarded\b|https?:\/\//i.test(text)) return false
  const named = /^(?:(?:hey|hi|yo|ok(?:ay)?)\s+)?(?:big\s*)?clung(?:us|craft)\b[,:!\s-]*/i
  if (!source.addressed && !named.test(text)) return false
  const request = text.replace(named, '').replace(/<@!?\d+>[,:!\s-]*/g, '').trim()
    .replace(/^(?:please\s+)?(?:(?:can|could|will|would)\s+you\s+)?(?:please\s+)?/i, '')
    .replace(/[.?!\s]+$/, '').replace(/,?\s+please$/i, '').trim()
  if (action === 'pause') return /^(?:pause|stop playing|hold up)(?: (?:the game|minecraft|clungcraft|playing))?$/i.test(request)
  if (action === 'resume') return /^(?:resume|unpause|continue playing|keep playing|start playing again)(?: (?:the game|minecraft|clungcraft|playing))?$/i.test(request)
  if (!goal || /^(?:no|not|never|don['’]?t|do not|pause|resume|unpause|what|why|when|how|if)\b/i.test(request)) return false
  // Keep constraints intact. Only remove a conversational lead-in, never select
  // a fragment out of a discussion about a different goal.
  const words = request.toLowerCase().replace(/\s+/g, ' ')
  const phrase = goal.toLowerCase().replace(/\s+/g, ' ').replace(/[.?!\s]+$/, '')
  const objective = words.replace(/^(?:(?:set|change|switch) (?:your |the )?(?:goal|mission) to |(?:new )?(?:goal|mission)[: ]+|in (?:minecraft|clungcraft),? |go )/, '')
  return !!phrase && (words === phrase || objective === phrase)
}

type Fields = Record<string, unknown>
function short(value: unknown, max = 80) {
  if (typeof value === 'string') return value.replace(/\s+/g, ' ').slice(0, max)
  if (typeof value === 'number' && Number.isFinite(value)) return value
}
function actions(value: unknown) {
  if (!Array.isArray(value)) return []
  return value.slice(0, 4).map(item => ({ label: short(item?.label), status: short(item?.status, 16) }))
}

// Do not forward raw commands, model input, error strings or connection details.
function status(view: Fields) {
  const world = view.world as Fields | undefined
  const target = view.target as Fields | undefined
  return JSON.stringify({
    at: short(view.at), status: short(view.status), turn: short(view.turn),
    goal: short(view.goal, 300), currentGoal: short(view.currentGoal, 300), queuedGoal: short(view.queuedGoal, 300),
    ...craftAgenda(view),
    target: target && { item: short(target.item), have: short(target.have), count: short(target.count) },
    world: world && {
      pos: Array.isArray(world.pos) && world.pos.every(Number.isFinite) ? world.pos.slice(0, 3) : undefined,
      dimension: short(world.dimension), time: short(world.time), hp: short(world.hp),
      food: short(world.food), oxygen: short(world.oxygen), held: short(world.held),
    },
    actions: actions(view.actions), recent: actions(view.recent),
  })
}

export async function craftChatStep(client: Client, control: Pool, roomId: string, args: Fields): Promise<string> {
  if (!optedIn(roomId)) return 'Clungcraft is unavailable in this room.'
  const { action, sourceSeq } = args
  if (typeof sourceSeq !== 'number' || !Number.isInteger(sourceSeq) || sourceSeq < 1 || sourceSeq > 2147483647 ||
      (action !== 'status' && action !== 'pause' && action !== 'resume' && action !== 'steer') ||
      Object.keys(args).some(key => key !== 'action' && key !== 'sourceSeq' && !(action === 'steer' && key === 'goal')))
    return 'Invalid Clungcraft request. Nothing was dispatched.'
  const goal = typeof args.goal === 'string' ? args.goal.trim() : ''
  if (action === 'steer' && (!goal || Buffer.byteLength(goal) > 300 || /[\p{Cc}\p{Cf}]|^\//u.test(goal)))
    return 'Use one plain in-game goal of 1–300 UTF-8 bytes. Nothing was dispatched.'

  let sending = false
  try {
    const source = (await control.query<Source>(sourceQuery, [roomId, sourceSeq])).rows[0]
    if (source && !permitted(roomId, source)) return 'Clungcraft is unavailable in this room.'
    if (!source || (action !== 'status' && !requestedChange(source, action, goal)))
      return 'Nothing was dispatched. Ask for a direct, plain request such as “Clungus, build a shelter” or “Clungus, pause Minecraft”.'
    await assertAllowed(control, roomId)
    return await client.connection.withDeadline(Date.now() + 8000, async () => {
      const handle = client.workflow.getHandle('clungcraft-clungus')
      if (action === 'status') return status(await handle.query<Fields>('craftStatus'))
      sending = true
      if (action === 'steer') {
        await handle.signal('craftSteer', { goal, requestId: roomId + '/craft/' + sourceSeq })
        return 'Goal sent for the next action batch. If paused, I stay paused.'
      }
      await handle.signal('craftControl', action)
      return action === 'pause' ? 'Pause requested at the next batch boundary. The world keeps running.' : 'Resume requested.'
    })
  } catch (error) {
    if (error instanceof ControlHold) return 'Clungus is ' + error.state + '. Nothing was dispatched.'
    return sending ? 'Delivery uncertain. Check status before another change.' : 'Live game unavailable. No change sent.'
  }
}
