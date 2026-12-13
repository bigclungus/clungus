import { DiscordAPIError, Routes, type REST } from 'discord.js'
import type { DiscordImageRef, Route } from '../../core/src/types.js'

export interface DiscordAction {
  roomId: string
  jobId?: string
  name: 'set_nickname' | 'add_reaction'
  args: Record<string, unknown>
}

export interface DiscordActionActivities {
  createDiscordThread(input: {roomId:string; seq:number; name:string; jobId?:string}): Promise<{channelId:string; receipt:string}>
  performDiscordAction(action: DiscordAction): Promise<string>
  // Keep the registered Temporal activity name for histories recorded before text uploads.
  openDiscordImage(action: { roomId: string; jobId?: string; seq: number; name?: string; offset?: number }):
    Promise<{ content: string; image?: DiscordImageRef }>
}

const snowflake = /^[1-9][0-9]{0,19}$/
const emojiSequence = new RegExp('^\\p{RGI_Emoji}$', 'v')

function reaction(value: unknown): string {
  if (typeof value === 'string' && value.length <= 120) {
    const custom = /^<a?:(\w{2,32}:[1-9][0-9]{0,19})>$/.exec(value)
    if (custom) return custom[1]!
    if (/^\w{2,32}:[1-9][0-9]{0,19}$/.test(value) || emojiSequence.test(value)) return value
    if (emojiSequence.test(value + '\uFE0F')) return value + '\uFE0F'
  }
  throw new Error('Provide one Unicode emoji or a Discord custom emoji such as <:name:id>.')
}

export async function applyDiscordAction(rest: Pick<REST, 'patch' | 'put'>, route: Route, action: DiscordAction,
  resolveMessage: (seq: number) => Promise<string | undefined>, beforeWrite: () => Promise<void>, signal: AbortSignal) {
  try {
    const { args } = action
    if (action.name === 'set_nickname') {
      if (!route.guildId) throw new Error('Nicknames are available only in a server.')
      if (typeof args.nickname !== 'string' || [...args.nickname].length > 32 || (args.nickname && !args.nickname.trim())) {
        throw new Error('Provide a nickname of up to 32 characters or an empty string to clear it.')
      }
      await beforeWrite()
      const member = await rest.patch(Routes.guildMember(route.guildId), { body: { nick: args.nickname || null }, signal }) as { nick?: string | null }
      if ((member.nick ?? '') !== args.nickname) throw new Error('Discord returned a different nickname. The requested change is unconfirmed.')
      return args.nickname ? 'Discord confirmed your server nickname change.' : 'Discord confirmed your server nickname was cleared.'
    }
    if (action.name !== 'add_reaction') throw new Error('Unknown Discord action.')
    const emoji = reaction(args.emoji)
    if ((args.messageId === undefined) === (args.seq === undefined)) throw new Error('Supply either messageId or a sequence number from this room.')
    if (args.seq !== undefined && !(typeof args.seq === 'number' && Number.isSafeInteger(args.seq) && args.seq > 0)) {
      throw new Error('Use a positive room sequence number.')
    }
    const id = args.seq === undefined ? args.messageId : await resolveMessage(args.seq as number)
    if (typeof id !== 'string' || !snowflake.test(id)) throw new Error('No Discord message matches this target in the current room.')
    await beforeWrite()
    await rest.put(Routes.channelMessageOwnReaction(route.channelId, id, emoji), { signal })
    return 'Discord confirmed your reaction on message ' + id + '.'
  } catch (error) {
    if (error instanceof DiscordAPIError) {
      throw new Error('Discord rejected the action (code ' + error.code + ', HTTP ' + error.status + ').')
    }
    throw error
  }
}
