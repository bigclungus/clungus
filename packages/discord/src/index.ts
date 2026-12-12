import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { ActivityType, ChannelType, Client, DiscordAPIError, Events, GatewayIntentBits, MessageType, Partials, Routes, type Message } from 'discord.js';
import type { InboundMessage, Route } from '../../core/src/types.js';

export interface DiscordOptions {
  token: string;
  channelIds: string[];
  onMessage: (message: InboundMessage) => Promise<void>;
}

export interface PresenceActivity {
  chat: boolean;
  job: boolean;
  dream: boolean;
}

function activityLabel({ chat, job, dream }: PresenceActivity): string {
  const labels = [];
  if (chat) labels.push('Chatting');
  if (job) labels.push('Working on a job');
  if (dream) labels.push('Dreaming');
  return labels.join(' · ');
}

export class DiscordDeliveryError extends Error {
  constructor(message: string, readonly ambiguous: boolean, options?: ErrorOptions) {
    super(message, options);
    this.name = 'DiscordDeliveryError';
  }
}

function isAllowed(route: Route, allowed: Set<string>): boolean {
  return allowed.has(route.channelId) || (route.parentId !== null && allowed.has(route.parentId));
}

function incoming(message: Message, allowed: Set<string>): InboundMessage | undefined {
  if (message.author.bot || message.webhookId || message.system) return;
  const channel = message.channel;
  const parentId = channel.isThread() ? channel.parentId : null;
  // Only public threads under explicitly admitted parents share the parent audience.
  // An individually admitted thread provides no evidence of access to its siblings.
  const publicThread = channel.type === ChannelType.PublicThread || channel.type === ChannelType.AnnouncementThread;
  const sharedRoot = channel.type === ChannelType.GuildText || channel.type === ChannelType.GuildAnnouncement;
  const shared = message.guildId !== null && (channel.isThread()
    ? publicThread && parentId !== null && allowed.has(parentId)
    : sharedRoot && allowed.has(message.channelId));
  const route: Route = {
    guildId: message.guildId,
    channelId: message.channelId,
    parentId,
    visibility: shared ? 'public' : 'private',
    ...(message.guildId && 'name' in channel && channel.name && { displayName: channel.name }),
  };
  if (!isAllowed(route, allowed)) return;

  const attachments = message.attachments.map(file => ({ name: file.name, url: file.url }));
  const replyToId = message.type === MessageType.Reply ? message.reference?.messageId : undefined;
  return {
    id: message.id,
    route,
    authorId: message.author.id,
    authorName: message.member?.displayName ?? message.author.displayName,
    content: message.content,
    createdAt: message.createdAt.toISOString(),
    ...(replyToId && { replyToId }),
    ...(attachments.length > 0 && { attachments }),
  };
}

export async function startDiscord({ token, channelIds, onMessage }: DiscordOptions) {
  const allowed = new Set(channelIds);
  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent,
      GatewayIntentBits.DirectMessages],
    partials: [Partials.Channel],
    presence: { status: 'idle', activities: [] },
    rest: { retries: 0 },
  });
  const queues = new Map<string, Promise<void>>();
  const stopping = new AbortController();
  const drainFailures: unknown[] = [];
  let publishedActivity: string | undefined;
  client.on(Events.ShardReady, () => { publishedActivity = undefined; });

  async function persist(message: InboundMessage): Promise<void> {
    let backoffMs = 250;
    for (;;) {
      try {
        await onMessage(message);
        return;
      } catch (cause) {
        console.error(`Discord ingress failed for channel ${message.route.channelId}, message ${message.id}`, cause);
        if (stopping.signal.aborted) {
          drainFailures.push(cause);
          return;
        }
        await delay(backoffMs, undefined, { signal: stopping.signal }).catch(() => {});
        backoffMs = Math.min(backoffMs * 2, 30_000);
      }
    }
  }

  function receive(raw: Message): void {
    const message = incoming(raw, allowed);
    if (!message) return;
    const key = message.route.channelId;
    const previous = queues.get(key) ?? Promise.resolve();
    const pending = previous.then(() => persist(message));
    queues.set(key, pending);
    const clear = () => {
      if (queues.get(key) === pending) queues.delete(key);
    };
    void pending.then(clear, clear);
  }

  client.on(Events.Error, error => console.error('Discord client error', error));
  client.on(Events.MessageCreate, receive);
  try {
    await client.login(token);
  } catch (error) {
    await client.destroy();
    throw error;
  }

  return {
    updatePresence(activity: PresenceActivity): void {
      if (!client.isReady()) return;
      const label = activityLabel(activity);
      if (label === publishedActivity) return;
      client.user.setPresence({
        status: label ? 'online' : 'idle',
        activities: label ? [{ type: ActivityType.Custom, name: 'Custom Status', state: label }] : [],
      });
      publishedActivity = label;
    },
    async showTyping(route: Route): Promise<void> {
      if (isAllowed(route, allowed)) {
        await client.rest.post(Routes.channelTyping(route.channelId), { signal: AbortSignal.timeout(3000) });
      }
    },
    async send(route: Route, text: string, deliveryId: string): Promise<string> {
      if (!isAllowed(route, allowed) || !deliveryId || !text.trim() || text.length > 2000) {
        throw new DiscordDeliveryError('Invalid Discord route, delivery ID, or message length', false);
      }
      // Only this snowflake can receive this outbox item, including when a thread is unavailable.
      const channel = await client.channels.fetch(route.channelId).catch(cause => {
        throw new DiscordDeliveryError(`Could not fetch Discord channel ${route.channelId}`, false, { cause });
      });
      if (!channel?.isSendable()) throw new DiscordDeliveryError('Discord destination is unavailable', false);
      const guildId = 'guildId' in channel ? channel.guildId : null;
      const parentId = channel.isThread() ? channel.parentId : null;
      if (guildId !== route.guildId || parentId !== route.parentId) {
        throw new DiscordDeliveryError('Discord destination differs from the recorded route', false);
      }
      const nonce = createHash('sha256').update(`${route.channelId}/${deliveryId}`).digest('hex').slice(0, 25);
      try {
        const sent = await channel.send({ content: text, nonce, enforceNonce: true, allowedMentions: { parse: [] } });
        return sent.id;
      } catch (cause) {
        const rejected = cause instanceof DiscordAPIError && cause.status >= 400 && cause.status < 500 && cause.status !== 408;
        throw new DiscordDeliveryError(`Discord delivery ${deliveryId} failed`, !rejected, { cause });
      }
    },
    async close(): Promise<void> {
      client.off(Events.MessageCreate, receive);
      stopping.abort();
      await Promise.all(queues.values());
      await client.destroy();
      if (drainFailures.length) throw new AggregateError(drainFailures, 'Discord ingress failed while shutting down');
    },
  };
}
