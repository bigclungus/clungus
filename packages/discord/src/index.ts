import { setTimeout as delay } from 'node:timers/promises';
import { ActivityType, ChannelType, Client, DiscordAPIError, Events, GatewayIntentBits, MessageReferenceType, MessageType, Partials, PermissionFlagsBits, Routes, type Message } from 'discord.js';
import type { InboundMessage, Route } from '../../core/src/types.js';
import { discordDeliveryNonce } from '../../core/src/discord-nonce.js';
import { MAX_IMAGE_UPLOAD_BYTES, imageMimeType, validateImageBytes, validImageName } from '../../core/src/image-upload.js';
import { discoverHistoryRooms } from './discover.js';
import { applyDiscordAction, type DiscordAction } from './actions.js';
import { discordAttachment } from './attachments.js';
import { discordJobCards, type CardHandler } from './job-cards.js';
import { clungcraftLauncher } from './clungcraft-launch.js';
import { clungcraftConsole, type CraftConsole } from './clungcraft-console.js';
import { dashboardInvites, prepareDashboardInvite } from './dashboard-invite.js';
import { recoverHistory, type RecoveryStore } from './history.js';

export interface DiscordOptions {
  token: string;
  channelIds: string[];
  onMessage: (message: InboundMessage) => Promise<void>;
  onDelivery?: (route: Route, nonce: string, messageId: string) => Promise<void>;
  recovery?: RecoveryStore;
  onCard?: CardHandler;
  watchChannels?: string[];
  craftConsole?: CraftConsole;
  dashboardInvite?: Parameters<typeof dashboardInvites>[1];
}

export interface DiscordImageAttachment {
  name: string;
  mimeType: string;
  data: Buffer;
}

export function outboundMessageOptions(text: string, nonce: string, replyToId?: string,
  attachment?: DiscordImageAttachment) {
  return {
    ...(text.trim() && {content: text}),
    nonce,
    enforceNonce: true,
    allowedMentions: { parse: [], repliedUser: false },
    ...(replyToId && {reply: {messageReference: replyToId, failIfNotExists: true}}),
    ...(attachment && {files: [{ attachment: attachment.data, name: attachment.name }]}),
  };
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

function messageRoute(message: Message, allowed: Set<string>): Route {
  const channel = message.channel;
  const parentId = channel.isThread() ? channel.parentId : null;
  // Only public threads under explicitly admitted parents share the parent audience.
  // An individually admitted thread provides no evidence of access to its siblings.
  const publicThread = channel.type === ChannelType.PublicThread || channel.type === ChannelType.AnnouncementThread;
  const sharedRoot = channel.type === ChannelType.GuildText || channel.type === ChannelType.GuildAnnouncement;
  const shared = message.guildId !== null && (channel.isThread()
    ? publicThread && parentId !== null && allowed.has(parentId)
    : sharedRoot && allowed.has(message.channelId));
  return {
    guildId: message.guildId,
    channelId: message.channelId,
    parentId,
    visibility: shared ? 'public' : 'private',
    ...(message.guildId && 'name' in channel && channel.name && { displayName: channel.name }),
  };
}

// A forward carries no top-level content: Discord puts the original message in
// messageSnapshots instead. Render those snapshots so a forward is not ingested
// as an empty body whose text nobody can read.
function forwardedContent(message: Message): string {
  if (message.reference?.type !== MessageReferenceType.Forward) return '';
  const forwarded: string[] = [];
  for (const snapshot of message.messageSnapshots.values()) {
    const text = snapshot.content?.trim();
    const files = (snapshot.attachments?.map(file => file.name) ?? []).filter(Boolean);
    const body = [text, files.length > 0 ? `[attachments: ${files.join(', ')}]` : ''].filter(Boolean).join(' ');
    const author = snapshot.author?.displayName;
    if (body) forwarded.push(`[forwarded${author ? ` from ${author}` : ''}] ${body}`);
  }
  return forwarded.join('\n');
}

export function incoming(message: Message, allowed: Set<string>, botId: string | undefined): InboundMessage | undefined {
  if (message.author.bot || message.webhookId || message.system) return;
  const route = messageRoute(message, allowed);
  if (!isAllowed(route, allowed)) return;

  const attachments = message.attachments.map(file => ({
    id: file.id, name: file.name, ...(file.contentType && { contentType: file.contentType }),
  }));
  const replyToId = message.type === MessageType.Reply ? message.reference?.messageId : undefined;
  const addressedToClungus = botId && (message.mentions.users.has(botId) || message.mentions.repliedUser?.id === botId);
  return {
    id: message.id,
    route,
    authorId: message.author.id,
    authorName: message.member?.displayName ?? message.author.displayName,
    content: [message.content, forwardedContent(message)].filter(Boolean).join('\n\n'),
    createdAt: message.createdAt.toISOString(),
    ...(replyToId && { replyToId }),
    ...(addressedToClungus && { addressedToClungus: true }),
    ...(attachments.length > 0 && { attachments }),
  };
}

export async function startDiscord({ token, channelIds, onMessage, onDelivery, recovery, onCard, dashboardInvite, watchChannels, craftConsole }: DiscordOptions) {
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
  const startedAt = new Date().toISOString();
  const verified = new Map<string, number>();
  const scheduled = new Map<string, number>();
  let epoch = 0;
  let discoverAgain = false;
  let discovery: Promise<void> | undefined;
  let lastDiscovery: Date | undefined;
  let timer: NodeJS.Timeout | undefined;
  let publishedActivity: string | undefined;
  client.on(Events.ShardReady, () => { publishedActivity = undefined; });

  async function retry(channelId: string, work: () => Promise<void>): Promise<void> {
    let backoffMs = 250;
    for (;;) {
      try {
        await work();
        return;
      } catch (cause) {
        if (!stopping.signal.aborted) console.error(`Discord ingress failed for channel ${channelId}`, cause);
        if (stopping.signal.aborted) {
          drainFailures.push(cause);
          return;
        }
        await delay(backoffMs, undefined, { signal: stopping.signal }).catch(() => {});
        backoffMs = Math.min(backoffMs * 2, 30_000);
      }
    }
  }

  function enqueue(key: string, work: () => Promise<void>): void {
    if (stopping.signal.aborted) return;
    const previous = queues.get(key) ?? Promise.resolve();
    const pending = previous.then(() => retry(key, work));
    queues.set(key, pending);
    const clear = () => {
      if (queues.get(key) === pending) queues.delete(key);
    };
    void pending.then(clear, clear);
  }

  async function reconcile(id: string, generation: number) {
    if (!recovery || stopping.signal.aborted) return;
    try {
      const channel = await client.channels.fetch(id);
      if (!channel || !channel.isTextBased() || !('messages' in channel)) return;
      const parent = channel.isThread() ? channel.parentId : null;
      const admission = parent && allowed.has(parent) ? parent : id;
      if (!allowed.has(admission)) return;
      const lower = await recovery.discordRecoveryStart(id, admission, startedAt);
      const last = (await channel.messages.fetch({ limit: 1, cache: false })).first();
      if (last) {
        await recoverHistory(lower, last.id, async after => {
          const page = await channel.messages.fetch({ after, limit: 100, cache: false });
          return page.map(raw => ({ id: raw.id, message: incoming(raw, allowed, client.user?.id) }));
        }, (through, messages, contextOnly) => recovery.ingestDiscordRecovery(id, through, messages, contextOnly),
        stopping.signal);
      }
      if (epoch === generation) verified.set(id, generation);
    } catch (error) {
      if (stopping.signal.aborted) return;
      // A deleted thread or revoked history permission must not strand messages
      // the gateway still receives. No checkpoint advances on a failed read.
      if (!(error instanceof DiscordAPIError) || ![403,404].includes(error.status)) throw error;
      console.warn('Discord history unavailable', id, error.code);
    }
  }

  function receive(raw: Message): void {
    // Discord returns our nonce on MESSAGE_CREATE, including when the sender
    // lost its HTTP response. History fetches are not a source for this field.
    if (onDelivery && raw.author.id === client.user?.id && !raw.webhookId && !raw.system &&
        typeof raw.nonce === 'string' && /^[0-9a-f]{25}$/.test(raw.nonce)) {
      const route = messageRoute(raw,allowed);
      const nonce = raw.nonce;
      if (isAllowed(route,allowed)) enqueue(route.channelId, () => onDelivery(route,nonce,raw.id));
      return;
    }
    const message = incoming(raw, allowed, client.user?.id);
    if (!message) return;
    const id = message.route.channelId;
    enqueue(id, async () => {
      if (recovery && verified.get(id) !== epoch) await reconcile(id, epoch);
      await onMessage(message); // overlapping REST and gateway delivery deduplicate by Discord ID
    });
  }

  function scanRoom(id: string) {
    const generation = epoch;
    if (scheduled.get(id) === generation) return;
    scheduled.set(id, generation);
    enqueue(id, async () => {
      await reconcile(id, generation);
      if (scheduled.get(id) === generation) scheduled.delete(id);
    });
  }

  function scan() {
    if (!recovery || stopping.signal.aborted || !client.isReady()) return;
    if (discovery) { discoverAgain = true; return; }
    const began = new Date();
    for (const id of allowed) scanRoom(id);
    discovery = (async () => {
      const since = lastDiscovery ?? await recovery.discordRecoverySince(channelIds, startedAt);
      await discoverHistoryRooms(client, channelIds, since, scanRoom, stopping.signal);
      lastDiscovery = began;
    })().catch(error => {
      if (!stopping.signal.aborted) console.warn('Discord thread discovery incomplete', error);
    }).finally(() => {
      discovery = undefined;
      if (discoverAgain) { discoverAgain = false; scan(); }
    });
  }

  const invalidate = () => { epoch++; verified.clear(); };
  client.on(Events.ShardDisconnect, invalidate);
  client.on(Events.ShardReconnecting, invalidate);
  client.on(Events.ShardReady, () => { invalidate(); scan(); });
  client.on(Events.ShardResume, () => { invalidate(); scan(); });
  client.on(Events.ClientReady, scan);
  client.on(Events.Error, error => console.error('Discord client error', error));
  client.on(Events.MessageCreate, receive);
  const cards = discordJobCards(client,verifyRoute,onCard);
  const closeLauncher = clungcraftLauncher(client, allowed, watchChannels ?? []);
  const minecraft = craftConsole && clungcraftConsole(client, allowed, craftConsole);
  const onMinecraft = (interaction: Parameters<NonNullable<typeof minecraft>['interact']>[0]) => {
    void minecraft?.interact(interaction).catch(() => console.warn('Discord Minecraft interaction failed'));
  };
  if (minecraft) client.on(Events.InteractionCreate, onMinecraft);
  const invites = dashboardInvite && dashboardInvites(client, dashboardInvite);
  const onInvite = (interaction: Parameters<NonNullable<typeof invites>['interact']>[0]) => {
    void invites?.interact(interaction).catch(() => console.warn('Discord dashboard invite interaction failed'));
  };
  if (invites) client.on(Events.InteractionCreate, onInvite);
  async function registerCommand(name: string, operation: () => Promise<void>) {
    while (!stopping.signal.aborted) {
      try { await operation(); console.info('Discord command registered', name); return; }
      catch { console.warn('Discord command registration deferred', name); }
      await delay(30000,undefined,{signal:stopping.signal}).catch(()=>{});
    }
  }
  const register = () => {
    if (minecraft) void registerCommand('mc', minecraft.register);
    if (invites) void registerCommand('clungus-invite', invites.register);
  };
  client.once(Events.ClientReady,register);
  try {
    await client.login(token);
    if (recovery) {
      scan();
      timer = setInterval(scan, 5 * 60_000);
      timer.unref();
    }
  } catch (error) {
    await client.destroy();
    throw error;
  }

  async function verifyRoute(route: Route) {
    if (!isAllowed(route, allowed)) throw new Error('Room is not enabled.');
    const channel = await client.channels.fetch(route.channelId, { force: true });
    if (!channel || ('guildId' in channel ? channel.guildId : null) !== route.guildId ||
        (channel.isThread() ? channel.parentId : null) !== route.parentId) {
      throw new Error('Discord room no longer matches the recorded route.');
    }
    return channel;
  }
  return {
    applicationId: client.application?.id ?? client.user?.id,
    async canWatch(channelId:string, guildId:string, userId:string) {
      if (!allowed.has(channelId)) return false;
      const channel = await client.channels.fetch(channelId, {force:true});
      if (!channel || !('guild' in channel) || channel.guildId !== guildId || !channel.isTextBased()) return false;
      const member = await channel.guild.members.fetch({user:userId,force:true,cache:false});
      const permissions = channel.permissionsFor(member);
      if (!permissions?.has([PermissionFlagsBits.ViewChannel,PermissionFlagsBits.ReadMessageHistory])) return false;
      if (channel.isVoiceBased() && !permissions.has(PermissionFlagsBits.Connect)) return false;
      if (channel.type === ChannelType.PrivateThread && !permissions.has(PermissionFlagsBits.ManageThreads))
        await channel.members.fetch({member:userId,force:true,cache:false});
      return true;
    },
    publishCard:cards.publish,
    prepareDashboardInvite: (guildId: string, recipientId: string, signal: AbortSignal) =>
      prepareDashboardInvite(client, guildId, recipientId, signal),
    async createThread(route: Route, anchor: string, name: string, check: () => Promise<void>, signal: AbortSignal): Promise<Route> {
      const parent = await verifyRoute(route);
      await check();
      if (parent.isThread()) return route;
      if (parent.type !== ChannelType.GuildText && parent.type !== ChannelType.GuildAnnouncement)
        throw new Error('Start a thread on a message in a server text or announcement channel.');
      // Discord gives a message-started thread the starter's ID. An uncertain POST
      // or a concurrent create can therefore be reconciled by reading the same ID.
      let thread;
      try {
        thread = await client.rest.post(Routes.threads(parent.id,anchor), {body:{name},signal});
      } catch (error) {
        thread = await client.rest.get(Routes.channel(anchor), {signal}).catch(() => { throw error; });
      }
      const t = thread as {id:string; guild_id:string; parent_id:string; type:number; name:string};
      if (t.id !== anchor || t.guild_id !== parent.guildId || t.parent_id !== parent.id ||
          (t.type !== ChannelType.PublicThread && t.type !== ChannelType.AnnouncementThread))
        throw new Error('Discord did not confirm the thread on this message.');
      return {guildId:t.guild_id, channelId:t.id, parentId:t.parent_id, visibility:'public', displayName:t.name};
    },
    async performAction(route: Route, action: DiscordAction, resolveMessage: (seq: number) => Promise<string | undefined>,
      check: () => Promise<void>, signal: AbortSignal): Promise<string> {
      if (action.roomId !== 'discord:' + route.channelId) throw new Error('Room is not enabled.');
      await verifyRoute(route);
      return applyDiscordAction(client.rest, route, action, resolveMessage, check, signal);
    },
    async findAttachment(route: Route, messageId: string, name: string | undefined, signal: AbortSignal) {
      await verifyRoute(route);
      return discordAttachment(client.rest, route.channelId, messageId, name, signal);
    },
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
    async send(route: Route, text: string, deliveryId: string, replyToId?: string,
      attachment?: { name: string; mimeType: string; data: Buffer }): Promise<string> {
      if (!isAllowed(route, allowed) || !deliveryId || (!text.trim() && !attachment) || text.length > 2000) {
        throw new DiscordDeliveryError('Invalid Discord route, delivery ID, or message length', false);
      }
      if (attachment) {
        const mime = imageMimeType(attachment.name);
        if (!validImageName(attachment.name) || !mime || mime !== attachment.mimeType ||
            !Buffer.isBuffer(attachment.data) || attachment.data.byteLength > MAX_IMAGE_UPLOAD_BYTES) {
          throw new DiscordDeliveryError('Invalid Discord image attachment', false);
        }
        validateImageBytes(mime, attachment.data);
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
      const nonce = discordDeliveryNonce(route.channelId,deliveryId);
      try {
        const sent = await channel.send(outboundMessageOptions(text, nonce, replyToId, attachment));
        return sent.id;
      } catch (cause) {
        const rejected = cause instanceof DiscordAPIError && cause.status >= 400 && cause.status < 500 && cause.status !== 408;
        throw new DiscordDeliveryError(`Discord delivery ${deliveryId} failed`, !rejected, { cause });
      }
    },
    async close(): Promise<void> {
      closeLauncher?.();
      cards.close();
      client.off(Events.ClientReady,register);
      if (minecraft) client.off(Events.InteractionCreate,onMinecraft);
      if (invites) client.off(Events.InteractionCreate,onInvite);
      client.off(Events.MessageCreate, receive);
      clearInterval(timer);
      stopping.abort();
      await discovery;
      await Promise.all(queues.values());
      await client.destroy();
      if (drainFailures.length) throw new AggregateError(drainFailures, 'Discord ingress failed while shutting down');
    },
  };
}
