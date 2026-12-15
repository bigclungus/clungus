import { ApplicationCommandOptionType, DiscordAPIError, MessageFlags, Routes, type Client, type Interaction } from 'discord.js'
import type { DashboardInviteResult } from '../../core/src/dashboard-invite.js'

const command = 'clungus-invite'
type Target = {interactionId:string; guildId:string; requesterId:string; recipientId:string; channelId:string}

function blocked(error: unknown) {
  return error instanceof DiscordAPIError && (error.status === 403 || error.status === 404)
}

export function dashboardInvites(client: Client, options: {
  guildId: string
  ownerId: string
  start(target: Target): Promise<DashboardInviteResult>
}) {
  return {
    async register() {
      await client.rest.post(Routes.applicationGuildCommands(client.user!.id, options.guildId), {body:{
        name:command, description:'DM a single-use Clungus dashboard invitation.',
        options:[{name:'person',description:'A member of this server',type:ApplicationCommandOptionType.User,required:true}],
      }})
    },
    async interact(i: Interaction) {
      if (!i.isChatInputCommand() || i.commandName !== command || i.guildId !== options.guildId) return
      if (i.user.id !== options.ownerId) {
        await i.reply({content:'Only the dashboard owner can send invitations.', flags:MessageFlags.Ephemeral})
        return
      }
      const person = i.options.getUser('person', true)
      if (person.bot || person.id === i.user.id) {
        await i.reply({content:'Choose another person in this server.', flags:MessageFlags.Ephemeral})
        return
      }
      await i.deferReply({flags:MessageFlags.Ephemeral})
      const result = await options.start({
        interactionId:i.id, guildId:options.guildId, requesterId:i.user.id, recipientId:person.id, channelId:i.channelId,
      }).catch(() => 'unavailable')
      const message = result === 'sent' ? 'Clungus sent the invitation by DM.' :
        result === 'blocked' ? 'Clungus could not DM that person. Check that they accept DMs from server members.' :
        'Clungus could not confirm delivery. Check with the recipient before sending another invite.'
      await i.editReply({content:message})
    },
  }
}

export async function prepareDashboardInvite(client: Client, guildId: string, recipientId: string, signal: AbortSignal) {
  try {
    await client.rest.get(Routes.guildMember(guildId, recipientId), {signal})
    const dm = await client.rest.post(Routes.userChannels(), {body:{recipient_id:recipientId}, signal}) as {id:string}
    return async (url: string, interactionId: string) => {
      try {
        await client.rest.post(Routes.channelMessages(dm.id), {body:{
          content: 'You’re invited to the Clungus Dashboard. Use this single-use link within 24 hours to create your account and register a passkey.\n<' +
            url + '>\nOnce you’re registered, open https://dashboard.clung.us/.',
          nonce:interactionId, enforce_nonce:true, allowed_mentions:{parse:[]}, flags:MessageFlags.SuppressEmbeds,
        }, signal})
        return true
      } catch (error) { if (blocked(error)) return false; throw error }
    }
  } catch (error) { if (blocked(error)) return undefined; throw error }
}
