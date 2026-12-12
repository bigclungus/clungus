import {
  ChannelType, DiscordAPIError, Routes,
  type APIChannel, type APIThreadChannel, type Client,
  type RESTGetAPIChannelUsersThreadsArchivedResult, type RESTGetAPIGuildThreadsResult,
} from 'discord.js'

function isThread(channel: APIChannel): channel is APIThreadChannel {
  return channel.type === ChannelType.PublicThread || channel.type === ChannelType.AnnouncementThread ||
    channel.type === ChannelType.PrivateThread
}

interface ArchiveScan {
  parentId: string
  joinedPrivate: boolean
  before?: string
  cursors: Set<string>
}

/** Enumerate message-bearing rooms, including threads archived during the recovery window. */
export async function discoverHistoryRooms(
  client: Client, channelIds: string[], since: Date, onRoom: (channelId: string) => void, signal: AbortSignal,
): Promise<void> {
  const cutoff = since.getTime()
  if (!Number.isFinite(cutoff)) throw new TypeError('Invalid Discord recovery timestamp')
  const seen = new Set<string>()
  const parentsByGuild = new Map<string, Set<string>>()
  const archives: ArchiveScan[] = []
  const failures: unknown[] = []
  function emit(id: string) {
    if (!seen.has(id)) {
      seen.add(id)
      onRoom(id)
    }
  }

  // Keep each listing independent. Deleted/inaccessible channels have no readable history.
  async function read<T>(path: `/${string}`, query?: URLSearchParams): Promise<T | undefined> {
    signal.throwIfAborted()
    try {
      return await client.rest.get(path, { query, signal }) as T
    } catch (error) {
      signal.throwIfAborted()
      if (!(error instanceof DiscordAPIError && (error.status === 403 || error.status === 404))) failures.push(error)
      return undefined
    }
  }

  for (const id of new Set(channelIds)) {
    const channel = await read<APIChannel>(Routes.channel(id))
    if (!channel || channel.id !== id) continue
    const isText = channel.type === ChannelType.GuildText
    const isNews = channel.type === ChannelType.GuildAnnouncement
    if (isText || isNews || isThread(channel) || channel.type === ChannelType.DM ||
      channel.type === ChannelType.GuildVoice || channel.type === ChannelType.GuildStageVoice) emit(id)
    if (!(isText || isNews || channel.type === ChannelType.GuildForum || channel.type === ChannelType.GuildMedia)) continue
    if (!channel.guild_id) continue
    const parents = parentsByGuild.get(channel.guild_id) ?? new Set<string>()
    parents.add(id)
    parentsByGuild.set(channel.guild_id, parents)
    archives.push({ parentId: id, joinedPrivate: false, cursors: new Set() })
    if (isText) archives.push({ parentId: id, joinedPrivate: true, cursors: new Set() })
  }

  for (const [guildId, parents] of parentsByGuild) {
    const active = await read<RESTGetAPIGuildThreadsResult>(Routes.guildActiveThreads(guildId))
    for (const thread of active?.threads ?? []) {
      if (isThread(thread) && thread.parent_id && parents.has(thread.parent_id)) emit(thread.id)
    }
  }

  // Round-robin pages so one busy parent does not hide all other parents until its scan finishes.
  while (archives.length) {
    const scan = archives.shift()!
    const path = scan.joinedPrivate ? Routes.channelJoinedArchivedThreads(scan.parentId) : Routes.channelThreads(scan.parentId, 'public')
    const query = new URLSearchParams({ limit: '100' })
    if (scan.before) query.set('before', scan.before)
    const page = await read<RESTGetAPIChannelUsersThreadsArchivedResult>(path, query)
    if (!page) continue
    for (const thread of page.threads) {
      if (!isThread(thread) || thread.parent_id !== scan.parentId) continue
      if ((thread.type === ChannelType.PrivateThread) !== scan.joinedPrivate) continue
      const archived = thread.thread_metadata?.archive_timestamp
      if (archived && Date.parse(archived) < cutoff) continue
      emit(thread.id)
    }
    if (!page.has_more) continue
    const tail = page.threads.at(-1)
    const last = tail && isThread(tail) ? tail : undefined
    // Public archives are ordered by archive time. Joined-private archives are ordered by
    // creation ID: even the oldest thread can have been reopened and archived yesterday.
    const next = scan.joinedPrivate ? last?.id : last?.thread_metadata?.archive_timestamp
    if (next && !scan.joinedPrivate && Date.parse(next) < cutoff) continue
    if (!next || scan.cursors.has(next)) {
      failures.push(new Error(`Discord archive pagination stalled for channel ${scan.parentId}`))
      continue
    }
    scan.cursors.add(next)
    scan.before = next
    archives.push(scan)
  }
  signal.throwIfAborted()
  if (failures.length) throw new AggregateError(failures, 'Some Discord room listings could not be read')
}
