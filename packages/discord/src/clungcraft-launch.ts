import { Events, MessageFlags, PermissionFlagsBits, type Client, type Interaction } from 'discord.js'

// Discord delivers the global launch command through the Gateway when its
// handler is APP_HANDLER. The operator owns that setting and command identity.
export function clungcraftLauncher(client: Client, allowed: ReadonlySet<string>, watchChannels: readonly string[]) {
  const channels = new Set(watchChannels.filter(id => allowed.has(id)))
  if (!channels.size) return

  async function launch(i: Interaction) {
    if (!i.isPrimaryEntryPointCommand() || i.commandName !== 'launch' || i.commandGuildId !== null ||
        i.applicationId !== client.application?.id || i.user.bot || i.replied || i.deferred) return

    // Respond within Discord's initial callback deadline using the permissions
    // on this interaction. The watch API independently rechecks membership,
    // thread access and guild permissions before exposing any stream or state.
    const channel = i.channel
    if (!i.inGuild() || !channels.has(i.channelId) || !channel?.isTextBased() ||
        !('guildId' in channel) || channel.guildId !== i.guildId ||
        !i.memberPermissions?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory]) ||
        (channel.isVoiceBased() && !i.memberPermissions.has(PermissionFlagsBits.Connect))) {
      await i.reply({content: 'Clungcraft is unavailable here.', flags: MessageFlags.Ephemeral})
      return
    }
    // Type 12 is the entire response. No defer, channel message or follow-up.
    await i.launchActivity()
  }
  const onInteraction = (i: Interaction) => {
    void launch(i).catch(() => console.warn('Clungcraft Activity launch failed'))
  }
  client.on(Events.InteractionCreate, onInteraction)
  return () => client.off(Events.InteractionCreate, onInteraction)
}
