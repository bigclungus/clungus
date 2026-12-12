export interface Route {
  guildId: string | null
  channelId: string
  parentId: string | null
  /** Public here means visible to the audience of its configured parent channel. */
  visibility?: 'public' | 'private'
  displayName?: string
}

export interface InboundMessage {
  id: string
  route: Route
  authorId: string
  authorName: string
  content: string
  createdAt: string
  replyToId?: string
  addressedToClungus?: boolean
  attachments?: { id: string; name: string; contentType?: string }[]
}

export interface DiscordImageRef {
  roomId: string
  seq: number
  attachmentId: string
}
