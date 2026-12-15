import {
  ApplicationCommandOptionType, ChannelType, MessageFlags, PermissionFlagsBits, Routes,
  type Client, type Interaction,
} from 'discord.js'

export interface CraftConsole {
  guildId: string
  ownerId: string
  channelIds: readonly string[]
  send(channelId: string, command: string): Promise<string>
}

const noMentions = {parse: []}
const unknown = 'Delivery uncertain. Check the game before issuing another command.'

function consoleReply(output: string) {
  // Server output can include player names, chat, links and Discord markup.
  const text = (output || unknown).replace(/`(?=`)/g, '`\u200b')
  const excerpt = text.length > 1992 ? text.slice(0, 1970).replace(/[\ud800-\udbff]$/, '') + '\n… (truncated)' : text
  return '```\n' + excerpt + '\n```'
}

export function clungcraftConsole(client: Client, allowed: ReadonlySet<string>, options: CraftConsole) {
  const channels = new Set(options.channelIds)
  const seen = new Set<string>()
  return {
    async register() {
      // Upsert just this guild command. Other commands belong to their own handlers.
      await client.rest.post(Routes.applicationGuildCommands(client.user!.id, options.guildId), {body:{
        name: 'mc', description: 'Run a Minecraft server console command (owner only).',
        options: [{name: 'command', description: 'One command, with or without a leading slash',
          type: ApplicationCommandOptionType.String, required: true, min_length: 1, max_length: 4000}],
      }})
    },
    async interact(i: Interaction) {
      if (!i.isChatInputCommand() || i.commandName !== 'mc' || i.applicationId !== client.application?.id ||
          !i.inGuild() || i.guildId !== options.guildId || i.commandGuildId !== options.guildId ||
          i.user.bot || i.replied || i.deferred || seen.has(i.id)) return

      const channel = i.channel
      const thread = channel?.isThread()
      const admitted = channel && channel.guildId === i.guildId && channels.has(i.channelId) && (thread
        ? (channel.type === ChannelType.PublicThread || channel.type === ChannelType.AnnouncementThread) &&
          !!channel.parentId && channels.has(channel.parentId) && allowed.has(channel.parentId)
        : (channel.type === ChannelType.GuildText || channel.type === ChannelType.GuildAnnouncement) && allowed.has(i.channelId))
      if (i.user.id !== options.ownerId || !admitted || !i.memberPermissions?.has([
        PermissionFlagsBits.ViewChannel, thread ? PermissionFlagsBits.SendMessagesInThreads : PermissionFlagsBits.SendMessages,
      ])) {
        await i.reply({content: 'Minecraft console access denied.', flags: MessageFlags.Ephemeral, allowedMentions: noMentions})
        return
      }

      const raw = i.options.getString('command') ?? ''
      const command = raw.trimStart().replace(/^\/\s*/, '')
      if (!command || raw.length > 4000 || /[\p{Cc}\u2028\u2029]/u.test(raw)) {
        await i.reply({content: 'Enter one Minecraft command on a single line (up to 4000 characters).',
          flags: MessageFlags.Ephemeral, allowedMentions: noMentions})
        return
      }

      // Reserve locally before yielding. Across gateways, Discord accepts the
      // initial acknowledgment only once. A failed defer must never dispatch.
      const id = i.id
      seen.add(id)
      setTimeout(() => seen.delete(id), 60_000).unref()
      await i.deferReply({flags: MessageFlags.Ephemeral})
      let output: string
      try { output = await options.send(i.channelId, command) }
      catch { output = unknown }
      await i.editReply({content: consoleReply(output), allowedMentions: noMentions})
    },
  }
}
