import { pathToFileURL } from "node:url";
import {
  ApplicationFlags, ChannelType, REST, Routes, type APIApplication,
  type APIChannel, type APIMessage, type APIUser,
} from "discord.js";
import { Pool, type PoolClient } from "pg";

type HistoryMessage = APIMessage & { member?: { nick?: string | null } };
const provenance = "discord-rest:v10/channel-messages";
const snowflake = /^[1-9]\d{14,19}$/;

function archiveRow(message: HistoryMessage, guildId: string, botUserId: string) {
  const author = message.author;
  const historicalSelf = author.id === botUserId && !message.webhook_id;
  const display = message.member?.nick || author.global_name || author.username;
  if (typeof message.content !== "string" || !display || !Number.isFinite(Date.parse(message.timestamp))) {
    throw new Error("Malformed Discord message body, sender or timestamp");
  }
  return {
    id: message.id, body: message.content, ts: message.timestamp,
    sender: historicalSelf ? "Clungus" : display,
    metadata: {
      guildId, authorId: author.id, authorDisplayName: display, authorUsername: author.username,
      authorGlobalName: author.global_name, authorBot: !!author.bot, historicalSelf,
      webhookId: message.webhook_id, messageType: message.type, flags: message.flags,
      editedAt: message.edited_timestamp, reference: message.message_reference,
      attachments: message.attachments, embeds: message.embeds, stickerItems: message.sticker_items,
      components: message.components, poll: message.poll, messageSnapshots: message.message_snapshots,
      mentionIds: message.mentions.map(user => user.id), mentionRoles: message.mention_roles,
    },
  };
}

export async function backfillDiscordHistory(
  db: PoolClient, channelId: string, botUserId: string,
  readPage: (before: string) => Promise<HistoryMessage[]>, guildId: string, apply: boolean,
) {
  const room = "discord:" + channelId;
  const settings = await db.query<{ baseline:string; route:{channelId:string; guildId:string; parentId:string|null}|null }>(
    `SELECT a.baseline::text, r.route FROM clungus_discord_admissions a
     LEFT JOIN clungus_rooms r ON r.room_id = 'discord:' || a.admitted_id WHERE admitted_id=$1`, [channelId]);
  const admission = settings.rows[0];
  if (!admission) throw new Error("Channel has no recorded gateway admission baseline");
  if (admission.route && (admission.route.guildId !== guildId || admission.route.channelId !== channelId || admission.route.parentId !== null)) {
    throw new Error("Stored room route differs from the verified Discord guild parent");
  }
  let before = BigInt(admission.baseline) + 1n;
  const report = {channelId, baseline:admission.baseline, pages:0, visible:0, alreadyStored:0, missing:0, inserted:0};
  for (;;) {
    const page = await readPage(before.toString());
    if (!page.length) break;
    let next = before;
    const ids = new Set<string>();
    for (const message of page) {
      if (message.channel_id !== channelId || !snowflake.test(message.id) || BigInt(message.id) >= before || ids.has(message.id)) {
        throw new Error("Discord returned an unexpected channel, duplicate ID or out-of-range message");
      }
      ids.add(message.id);
      if (BigInt(message.id) < next) next = BigInt(message.id);
    }
    await db.query(apply ? "BEGIN" : "BEGIN READ ONLY");
    try {
      if (apply) {
        // Coordinate with the SQLite importer, and any gateway writes to this room.
        // Gateway recovery starts strictly above this historical ceiling.
        await db.query("SELECT pg_advisory_xact_lock(813190127)");
        await db.query("SELECT 1 FROM clungus_rooms WHERE room_id=$1 FOR UPDATE", [room]);
      }
      const gaps = await db.query<{id:string}>(`SELECT p.id FROM unnest($1::text[]) AS p(id)
        WHERE NOT EXISTS (SELECT 1 FROM clungus_legacy_messages m WHERE m.message_id=p.id)
          AND NOT EXISTS (SELECT 1 FROM clungus_discord_history h WHERE h.message_id=p.id)
          AND NOT EXISTS (SELECT 1 FROM clungus_events e WHERE e.room_id=$2 AND e.kind='inbound' AND e.source_id=p.id)
          AND NOT EXISTS (SELECT 1 FROM clungus_events e WHERE e.room_id=$2 AND e.kind='delivered' AND e.metadata->>'messageId'=p.id)`,
        [[...ids], room]);
      if (apply && gaps.rows.length) {
        const wanted = new Set(gaps.rows.map(row => row.id));
        const data = page.filter(msg => wanted.has(msg.id)).map(msg => archiveRow(msg,guildId,botUserId));
        const saved = await db.query(`INSERT INTO clungus_discord_history
            (seq,message_id,channel_id,author_name,content,source_ts,created_at,provenance,archive_bucket,source_metadata)
          SELECT nextval('clungus_legacy_reply_seq'),p.id,$2,p.sender,p.body,p.ts,p.ts::timestamptz,$3,$4,p.metadata
          FROM jsonb_to_recordset($1::jsonb) p(id text,sender text,body text,ts text,metadata jsonb)
          ORDER BY p.id::numeric ON CONFLICT(message_id) DO NOTHING`,[JSON.stringify(data),channelId,provenance,room]);
        report.inserted += saved.rowCount ?? 0;
      }
      await db.query("COMMIT");
      report.visible += page.length;
      report.alreadyStored += page.length - gaps.rows.length;
      report.missing += gaps.rows.length;
      report.pages++;
    } catch (error) {
      await db.query("ROLLBACK");
      throw error;
    }
    before = next;
  }
  return report;
}

async function main() {
  const [mode,channelId,...extra] = process.argv.slice(2);
  if ((mode !== "inspect" && mode !== "import") || !channelId || !snowflake.test(channelId) || extra.length) {
    throw new Error("Usage: discord-history.js inspect|import <admitted-guild-channel-id>");
  }
  const allowed = (process.env.CLUNGUS_DISCORD_CHANNEL_IDS || "").split(",").map(id=>id.trim());
  if (!allowed.includes(channelId)) throw new Error("Target is outside CLUNGUS_DISCORD_CHANNEL_IDS");
  if (!process.env.DISCORD_TOKEN || !process.env.DATABASE_URL) throw new Error("Set the operator's DISCORD_TOKEN and DATABASE_URL");
  const rest = new REST({version:"10"}).setToken(process.env.DISCORD_TOKEN);
  const channel = await rest.get(Routes.channel(channelId)) as APIChannel;
  if (channel.id !== channelId || (channel.type !== ChannelType.GuildText && channel.type !== ChannelType.GuildAnnouncement) || !channel.guild_id) {
    throw new Error("Target must be a directly admitted guild text or announcement channel");
  }
  const bot = await rest.get(Routes.user()) as APIUser;
  const app = await rest.get(Routes.currentApplication()) as APIApplication;
  if (!bot.bot || !((app.flags ?? 0) & (ApplicationFlags.GatewayMessageContent | ApplicationFlags.GatewayMessageContentLimited))) {
    throw new Error("A bot with the Discord Message Content intent is required for a complete history import");
  }
  const messages = (query:URLSearchParams) => rest.get(Routes.channelMessages(channelId),{query}) as Promise<HistoryMessage[]>;
  // Discord can return an empty array when READ_MESSAGE_HISTORY is absent.
  if (!(await messages(new URLSearchParams({limit:"1"}))).length && channel.last_message_id) {
    throw new Error("Channel has a message ID but no visible history. Check Read Message History permission");
  }
  const pool = new Pool({connectionString:process.env.DATABASE_URL, max:1});
  try {
    const db = await pool.connect();
    try {
      const report = await backfillDiscordHistory(db,channelId,bot.id,
        before=>messages(new URLSearchParams({limit:"100",before})),channel.guild_id,mode === "import");
      console.log(JSON.stringify(report));
    } finally { db.release(); }
  } finally { await pool.end(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error=>{ console.error(error instanceof Error ? error.message : "Discord history operation failed"); process.exitCode=1; });
}
