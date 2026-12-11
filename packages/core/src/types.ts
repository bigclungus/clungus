export interface Route {
  guildId: string | null
  channelId: string
  parentId: string | null
}

export interface InboundMessage {
  id: string
  route: Route
  authorId: string
  authorName: string
  content: string
  createdAt: string
  replyToId?: string
  attachments?: { name: string; url: string }[]
}
