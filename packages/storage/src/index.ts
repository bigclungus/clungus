import { randomUUID } from "node:crypto";
import { Pool, type PoolClient } from "pg";
import type { InboundMessage, Route } from "../../core/src/types.js";
import type { ChatModelSource } from "../../core/src/feedback.js";
import { discordDeliveryNonce } from "../../core/src/discord-nonce.js";
import { isForegroundHandoff } from "../../core/src/job-card.js";
import { schema } from "./schema.js";
import { advanceRoomCursor, enrollAdmission, floorDate, initialFloor, lockDiscordRoom, recoverBatch, recoveryStart } from "./discord-intake.js";
import { archivePage, assembleMemory, authorizedRooms, around, nextBatch, search, type MemoryGroups } from "./memory.js";
import { semanticSchema } from "./semantic.js";
import { legacySchema } from "./legacy.js";
import { dreamSchema } from "../../dreaming/src/schema.js";

export interface OutboxAttachment {
  name: string;
  mimeType: string;
  data: Buffer;
}

export interface OutboxItem {
  id: string;
  kind: "send" | "wake";
  roomId: string;
  route: Route;
  text: string;
  leaseToken: string;
  replyToId: string | null;
  attachment?: OutboxAttachment;
}

interface JobState {
  threadRoomId?: string;
  waitRound?: number;
  milestone?: boolean;
  retryOf?: string;
  roomId: string;
  jobId: string;
  objective: string;
  status: string;
  detail?: string;
}

interface HistoryEvent {
  seq: number;
  kind: string;
  sourceId: string;
  authorName: string;
  content: string;
  metadata: unknown;
  createdAt: Date;
}

const eventColumns = `seq, kind, source_id AS "sourceId", author_name AS "authorName",
  content, metadata, created_at AS "createdAt"`;

function excerpt(text: string, limit: number): string {
  const bytes = Buffer.from(text);
  if (bytes.length <= limit) return text;
  return bytes.subarray(0, limit - 3).toString("utf8").replace(/\uFFFD$/, "") + "…";
}

function eventContent(row: HistoryEvent): string {
  const limit = 6200;
  if (row.kind === "job_result" && Buffer.byteLength(row.content) > limit) {
    // The workflow reads terminal fields for delivery if the chat model fails.
    // Clip values before serializing so a long result is still a valid record.
    try {
      const result = JSON.parse(row.content);
      if (typeof result?.detail === "string" && typeof result.jobId === "string") {
        const objective = typeof result.objective === "string" ? excerpt(result.objective,400) : undefined;
        for (let size=5000; size>=250; size=Math.floor(size/2)) {
          const json = JSON.stringify({jobId:result.jobId,objective,status:result.status,detail:excerpt(result.detail,size)});
          if (Buffer.byteLength(json)<=limit) return json;
        }
      }
    } catch { /* Some historical job notices are unstructured. */ }
  }
  return excerpt(row.content,limit);
}

function recentContext(rows: HistoryEvent[], budget: number): string {
  const lines: string[] = [];
  let bytes = 0;
  for (const {seq, kind, authorName, content, createdAt} of rows) {
    const line = JSON.stringify({seq, kind, authorName, content: excerpt(content, 520), createdAt});
    bytes += Buffer.byteLength(line) + 1;
    if (bytes > budget) break;
    lines.push(line);
  }
  return lines.reverse().join("\n");
}

function chunks(text: string): string[] {
  const parts: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + 2000, text.length);
    if (end < text.length) {
      const newline = text.lastIndexOf("\n", end - 1);
      if (newline >= start + 1000) end = newline + 1;
      else if (text.charCodeAt(end - 1) >= 0xd800 && text.charCodeAt(end - 1) <= 0xdbff) end--;
    }
    const part = text.slice(start, end);
    if (part.trim()) parts.push(part);
    start = end;
  }
  return parts;
}

async function appendEvent(db: PoolClient, roomId: string, kind: string, sourceId: string,
  author: string, content: string, metadata: unknown, createdAt?: string): Promise<void> {
  // Row locking serializes sequence assignment with commit order, including across replicas.
  const seq = await db.query<{ last_seq: number }>(
    "UPDATE clungus_rooms SET last_seq = last_seq + 1 WHERE room_id = $1 RETURNING last_seq", [roomId]);
  if (!seq.rowCount) throw new Error("Unknown room");
  await db.query(`INSERT INTO clungus_events
    (room_id,seq,kind,source_id,author_name,content,metadata,created_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,COALESCE($8::timestamptz,now()))`,
    [roomId, seq.rows[0]!.last_seq, kind, sourceId, author, content, JSON.stringify(metadata), createdAt]);
}

async function wake(db: PoolClient, roomId: string): Promise<void> {
  await db.query("INSERT INTO clungus_outbox (room_id,kind,text) VALUES ($1,'wake','')", [roomId]);
}

// Called with the room locked for sends. A null token is used only after
// matching a gateway receipt to an attempted send in this exact Discord room.
async function acknowledgeOutbox(db:PoolClient, id:string, leaseToken:string|null, messageId?:string) {
  const delivered = await db.query(`UPDATE clungus_outbox
    SET state='done',receipt=$3,lease_until=NULL,lease_token=NULL,last_error=NULL
    WHERE id=$1 AND state<>'done' AND (
      (lease_token=$2 AND state IN ('leased','parked')) OR
      ($2::uuid IS NULL AND kind='send' AND attempts>0))
    RETURNING kind,text,room_id,reply_to_id,turn_cursor,attachment_name`,[id,leaseToken,messageId]);
  const row = delivered.rows[0];
  if (row?.kind !== "send") return;
  await appendEvent(db,row.room_id,"delivered",id,"Clungus",
    row.text || (row.attachment_name ? `[image: ${row.attachment_name}]` : ""),
    {messageId,...(row.attachment_name && {attachmentName:row.attachment_name}),
      ...(row.reply_to_id && {replyToId:row.reply_to_id}),...(leaseToken === null && {gatewayReceipt:true})});
  if (row.turn_cursor === null) return;
  // The first part can be confirmed after its siblings were parked. Resume
  // only tails held for this reason, through the next independently failed part.
  await db.query(`UPDATE clungus_outbox part SET state='pending',last_error=NULL
    WHERE part.room_id=$1 AND part.turn_cursor=$2 AND part.id>$3 AND part.state='parked'
      AND part.last_error='Earlier part of reply was parked'
      AND NOT EXISTS (SELECT 1 FROM clungus_outbox earlier
        WHERE earlier.room_id=part.room_id AND earlier.turn_cursor=part.turn_cursor AND earlier.id<part.id
          AND earlier.state='parked' AND earlier.last_error IS DISTINCT FROM 'Earlier part of reply was parked')`,
    [row.room_id,row.turn_cursor,id]);
}

async function listJobs(db: PoolClient, roomId: string): Promise<string> {
  const result = await db.query(`SELECT job_id AS "jobId", left(objective,240) AS objective,
    status,left(detail,240) AS latest,updated_at AS "asOf",retry_of AS "retryOf",thread_room_id AS "updatesIn"
    FROM clungus_jobs WHERE room_id = $1 OR thread_room_id = $1
    ORDER BY (status IN ('running','waiting')) DESC, updated_at DESC, job_id LIMIT 48`, [roomId]);
  const entries: unknown[] = [];
  let bytes = 2;
  for (const job of result.rows) {
    bytes += Buffer.byteLength(JSON.stringify(job)) + 1;
    if (bytes > 1500) break;
    entries.push(job);
  }
  return JSON.stringify(entries);
}

export class Store {
  private readonly pool: Pool;
  private readonly admittedChannelIds: readonly string[];

  constructor(connectionString: string, admittedChannelIds: readonly string[] = [],
    private readonly memoryGroups: MemoryGroups = {}) {
    this.pool = new Pool({ connectionString });
    this.admittedChannelIds = admittedChannelIds;
  }

  private async threadStarter(db: PoolClient, roomId: string): Promise<string> {
    if (!this.admittedChannelIds.length) return "";
    const result = await db.query(`SELECT e.author_name AS "authorName", left(e.content,2000) AS content,
      e.created_at AS "createdAt" FROM clungus_rooms thread
      JOIN clungus_rooms parent ON parent.room_id='discord:' || (thread.route->>'parentId')
        AND parent.route->>'guildId' = thread.route->>'guildId'
      JOIN clungus_events e ON e.room_id=parent.room_id AND (
        (e.kind='inbound' AND e.source_id=thread.route->>'channelId') OR
        (e.kind='delivered' AND e.metadata->>'messageId'=thread.route->>'channelId'))
      WHERE thread.room_id=$1 AND thread.route->>'parentId' = ANY($2::text[]) LIMIT 1`,
    [roomId, this.admittedChannelIds]);
    return result.rowCount ? `\nParent channel thread starter\n${excerpt(JSON.stringify(result.rows[0]), 700)}` : "";
  }

  private async transaction<T>(work: (db: PoolClient) => Promise<T>, readOnly = false): Promise<T> {
    const db = await this.pool.connect();
    let discard = false;
    try {
      await db.query(readOnly ? "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY" : "BEGIN");
      const result = await work(db);
      await db.query("COMMIT");
      return result;
    } catch (error) {
      try { await db.query("ROLLBACK"); } catch { discard = true; }
      throw error;
    } finally {
      db.release(discard);
    }
  }

  async init(): Promise<void> {
    await this.transaction(async db => {
      await db.query("SELECT pg_advisory_xact_lock(813190127)");
      await db.query(schema);
      await db.query(legacySchema);
      await db.query(dreamSchema);
      await db.query(semanticSchema);
    });
  }

  async isSharedPersonaSource(roomId: string): Promise<boolean> {
    const allowed = await this.pool.query(`SELECT 1 FROM clungus_rooms r WHERE r.room_id=$1
      AND r.room_id='discord:' || (r.route->>'channelId') AND r.route ? 'parentId'
      AND NULLIF(r.route->>'guildId','') IS NOT NULL AND r.route->>'visibility'='public'
      AND COALESCE(r.route->>'parentId',r.route->>'channelId')=ANY($2::text[])
      AND NOT EXISTS (SELECT 1 FROM clungus_rooms parent WHERE parent.room_id='discord:' || (r.route->>'parentId')
        AND (parent.route->>'guildId') IS DISTINCT FROM (r.route->>'guildId'))`, [roomId, this.admittedChannelIds]);
    return allowed.rowCount === 1;
  }

  async close(): Promise<void> { await this.pool.end(); }

  async discordRecoveryStart(channelId: string, admittedParentOrSelfId: string, initializedAt: string): Promise<string> {
    return this.transaction(db=>recoveryStart(db,channelId,admittedParentOrSelfId,initialFloor(initializedAt)));
  }

  async discordRecoverySince(channelIds: readonly string[], startedAt: string): Promise<Date> {
    const floor = initialFloor(startedAt);
    return this.transaction(async db=>{
      let earliest = floor;
      for (const channelId of [...new Set(channelIds)].sort()) {
        const baseline = await enrollAdmission(db,channelId,floor);
        if (baseline < earliest) earliest = baseline;
      }
      return floorDate(earliest);
    });
  }

  async ingestDiscordRecovery(channelId: string, throughId: string, messages: InboundMessage[], contextOnly=false): Promise<void> {
    return this.transaction(db=>recoverBatch(db,channelId,throughId,messages,contextOnly));
  }

  async ingest(msg: InboundMessage): Promise<void> {
    const room = `discord:${msg.route.channelId}`;
    await this.transaction(async db => {
      await lockDiscordRoom(db,room,msg.route);
      const existing = await db.query(`SELECT 1 FROM clungus_events
        WHERE room_id = $1 AND kind = 'inbound' AND source_id = $2`, [room, msg.id]);
      if (existing.rowCount) return;
      await appendEvent(db, room, "inbound", msg.id, msg.authorName, msg.content,
        { authorId: msg.authorId, replyToId: msg.replyToId, addressedToClungus: msg.addressedToClungus, attachments: msg.attachments }, msg.createdAt);
      await wake(db, room);
    });
  }

  async typingRoutes(): Promise<Route[]> {
    const result = await this.pool.query<{route: Route}>(`
      SELECT r.route FROM clungus_rooms r
      WHERE r.last_seq > r.cursor AND EXISTS (
        SELECT 1 FROM clungus_events e WHERE e.room_id=r.room_id AND e.seq > r.cursor
          AND e.kind='inbound' AND e.created_at > now() - interval '10 minutes'
          AND e.metadata->>'recoveryContextOnly' IS DISTINCT FROM 'true'
      ) AND NOT EXISTS (
        SELECT 1 FROM clungus_control WHERE scope IN ('global', 'room:' || r.room_id)
      )`);
    return result.rows.map(row => row.route);
  }

  async presenceActivity(): Promise<{chat:boolean; job:boolean}> {
    return this.transaction(async db => {
      await db.query("SET LOCAL statement_timeout = '2s'");
      const result = await db.query<{chat:boolean; job:boolean}>(`SELECT EXISTS (
        SELECT 1 FROM clungus_rooms r JOIN clungus_events e ON e.room_id=r.room_id AND e.seq>r.cursor
        WHERE e.kind='inbound' AND e.created_at>now()-interval '10 minutes'
          AND e.metadata->>'recoveryContextOnly' IS DISTINCT FROM 'true'
          AND NOT EXISTS (SELECT 1 FROM clungus_control WHERE scope IN ('global','room:' || r.room_id))
        ) AS chat, EXISTS (
        SELECT 1 FROM clungus_jobs j WHERE j.status='running'
          AND NOT EXISTS (SELECT 1 FROM clungus_control WHERE scope IN ('global','room:' || j.room_id,'job:' || j.job_id))
        ) AS job`);
      return result.rows[0]!;
    },true);
  }

  async loadRoom(roomId: string) {
    return this.transaction(async db => {
      const room = await db.query<{cursor: number; isGuild: boolean}>(
        `SELECT cursor, route->>'guildId' IS NOT NULL AS "isGuild" FROM clungus_rooms WHERE room_id=$1`, [roomId]);
      if (!room.rowCount) throw new Error("Unknown room");
      const { cursor, isGuild } = room.rows[0]!;
      const {rows: awaiting} = await db.query<HistoryEvent>(`SELECT ${eventColumns} FROM clungus_events
        WHERE room_id = $1 AND seq > $2 AND kind IN ('job_result','inbound')
          AND metadata->>'recoveryContextOnly' IS DISTINCT FROM 'true'
        ORDER BY seq LIMIT 8`, [roomId, cursor]);
      if (!awaiting.length) return { cursor, events: [], context: "" };
      // Keep a restored exchange together even when a live turn was pending first.
      const batchOf = (event: HistoryEvent) => (event.metadata as {recoveryBatch?:string}).recoveryBatch;
      const batch = batchOf(awaiting[0]!);
      const boundary = awaiting.findIndex(row=>batchOf(row)!==batch);
      const pending = boundary < 0 ? awaiting : awaiting.slice(0,boundary);
      // A worker can post its result in the progress thread before returning it to chat.
      // Only a confirmed Discord send from this job in this room counts as prior delivery.
      const results = pending.filter(row=>row.kind==="job_result").map(row=>row.sourceId);
      const published = results.length ? (await db.query<{jobId:string; text:string; messageId:string}>(`
        SELECT j.job_id AS "jobId", post.text, post.receipt AS "messageId"
        FROM clungus_jobs j CROSS JOIN LATERAL (
          SELECT text,receipt FROM clungus_outbox
          WHERE room_id=$1 AND kind='send' AND state='done' AND receipt IS NOT NULL
            AND starts_with(update_key,j.job_id || '/step/')
          ORDER BY id DESC LIMIT 1
        ) post WHERE j.job_id=ANY($2::text[]) AND j.status='completed'
          AND coalesce(j.thread_room_id,j.room_id)=$1`, [roomId,results])).rows : [];
      const priorPosts = new Map(published.map(row=>[row.jobId,{messageId:row.messageId,text:excerpt(row.text,850)}]));
      const recent = await db.query<HistoryEvent>(`SELECT ${eventColumns} FROM clungus_events
        WHERE room_id = $1 AND (seq < $2 OR kind = 'delivered') ORDER BY seq DESC LIMIT 32`, [roomId, pending[0]!.seq]);
      const queued = await db.query(`SELECT id::text,state,left(text,256) AS text FROM clungus_outbox
        WHERE room_id=$1 AND kind='send' AND state <> 'done' ORDER BY id DESC LIMIT 4`, [roomId]);
      const recentJobs = await listJobs(db, roomId);
      const header = `Room ${roomId}${await this.threadStarter(db, roomId)}\nJobs ${recentJobs}` +
        `\nReplies awaiting confirmed delivery ${excerpt(JSON.stringify(queued.rows), 440)}\nRecent history\n`;
      const context = header + recentContext(recent.rows, 5900 - Buffer.byteLength(header));
      const replyId = (row: HistoryEvent) => (row.metadata as {replyToId?:string}).replyToId;
      const replyIds = pending.flatMap(row => replyId(row) ?? []);
      const repliedToClungus = new Set(replyIds.length && isGuild ? (await db.query<{id: string}>(
        `SELECT metadata->>'messageId' AS id FROM clungus_events
          WHERE room_id=$1 AND kind='delivered' AND (metadata->>'messageId')=ANY($2::text[])`, [roomId, replyIds],
      )).rows.map(row => row.id) : []);
      const events = pending.map(row => ({ ...row, content: eventContent(row),
        ...(row.kind==="job_result" && priorPosts.has(row.sourceId) && {priorPublicUpdate:priorPosts.get(row.sourceId)}),
        ...(repliedToClungus.has(replyId(row) ?? "") && { repliesToClungus: true }),
        createdAt: row.createdAt.toISOString() }));
      const rooms = await authorizedRooms(db, roomId, this.admittedChannelIds, this.memoryGroups);
      const memory = await assembleMemory(db, rooms, events[0]!.seq - 1,
        pending.filter(row=>row.kind==="inbound").map(row=>row.content).join("\n").slice(0,6000),replyIds,pending.at(-1)!.createdAt);
      // A reply can be committed or delivered after newer user messages have already
      // arrived. It belongs to the previous turn even when it falls outside memory's cutoff.
      const replies = await db.query<{throughSeq:number; state:string; text:string}>(`SELECT DISTINCT ON (turn_cursor)
        turn_cursor AS "throughSeq", state, left(text,320) AS text FROM clungus_outbox
        WHERE room_id=$1 AND kind='send' AND turn_cursor <= $2
        ORDER BY turn_cursor DESC, id LIMIT 3`, [roomId,cursor]);
      const priorReplies = replies.rows.reverse().map(row=>({...row, text:excerpt(row.text,320)}));
      return { cursor, events, context, memory, isGuild, priorReplies, recentJobs };
    }, true);
  }

  async queueUpdate(roomId: string, key: string, text: string, servedModel?:string,modelSource?:ChatModelSource,sourceCursor?:number): Promise<void> {
    await this.pool.query(`INSERT INTO clungus_outbox (room_id,kind,update_key,text,served_model,model_source,source_cursor) VALUES ($1,'send',$2,$3,$4,$5,$6)
      ON CONFLICT (room_id,update_key) WHERE update_key IS NOT NULL DO NOTHING`, [roomId, key, text,servedModel,modelSource,sourceCursor]);
  }

  async queueImage(roomId: string, key: string, text: string, attachment: OutboxAttachment,
    options: { replyToId?: string; jobId?: string } = {}): Promise<"queued"|"duplicate"> {
    return this.transaction(async db => {
      let destination = roomId;
      if (options.jobId) {
        const job = await db.query<{destination:string}>(`SELECT coalesce(thread_room_id,room_id) AS destination
          FROM clungus_jobs WHERE room_id=$1 AND job_id=$2`,[roomId, options.jobId]);
        if (!job.rowCount) throw new Error('Unknown job.');
        destination = job.rows[0]!.destination;
      }
      const room = await db.query("SELECT 1 FROM clungus_rooms WHERE room_id=$1 FOR UPDATE",[destination]);
      if (!room.rowCount) throw new Error('Unknown room.');
      const result = await db.query(`INSERT INTO clungus_outbox
        (room_id,kind,update_key,text,reply_to_id,attachment_name,attachment_mime,attachment_data)
        VALUES ($1,'send',$2,$3,$4,$5,$6,$7)
        ON CONFLICT (room_id,update_key) WHERE update_key IS NOT NULL DO NOTHING
        RETURNING 1`,[destination,key,text,options.replyToId ?? null,attachment.name,attachment.mimeType,attachment.data]);
      return result.rowCount ? "queued" : "duplicate";
    });
  }

  async registerJobThread(roomId:string, route:Route, jobId?:string): Promise<void> {
    if (!route.guildId || roomId !== 'discord:'+route.parentId || route.visibility !== 'public')
      throw new Error('Thread must belong to the originating channel.');
    await this.transaction(async db => {
      const parent = await db.query("SELECT 1 FROM clungus_rooms WHERE room_id=$1 AND route->>'guildId'=$2 FOR UPDATE",[roomId,route.guildId]);
      if (!parent.rowCount) throw new Error('Unknown parent channel.');
      const threadRoom = 'discord:'+route.channelId;
      await lockDiscordRoom(db,threadRoom,route);
      if (jobId !== undefined) {
        const bound = await db.query(`UPDATE clungus_jobs SET thread_room_id=$3 WHERE room_id=$1 AND job_id=$2
          AND (thread_room_id IS NULL OR thread_room_id=$3)`,[roomId,jobId,threadRoom]);
        if (!bound.rowCount) throw new Error('Job unavailable or already linked to a different thread.');
      }
    });
  }

  async queueJobThreadUpdate(roomId:string, jobId:string, key:string, text:string): Promise<string> {
    const result = await this.pool.query(`INSERT INTO clungus_outbox(room_id,kind,update_key,text)
      SELECT coalesce(j.thread_room_id,j.room_id),'send',$3,$4 FROM clungus_jobs j
      JOIN clungus_rooms r ON r.room_id=j.room_id WHERE j.room_id=$1 AND j.job_id=$2
        AND (j.thread_room_id IS NOT NULL OR r.route->>'parentId' IS NOT NULL)
        AND j.status='running'
      ON CONFLICT (room_id,update_key) WHERE update_key IS NOT NULL DO NOTHING
      RETURNING room_id`,[roomId,jobId,key,text]);
    if (result.rowCount) return 'Update queued in the job thread.';
    const prior = await this.pool.query("SELECT 1 FROM clungus_outbox WHERE update_key=$1 AND kind='send'",[key]);
    return prior.rowCount ? 'Update already queued in the job thread.' : 'This job needs a progress thread. Use create_thread with a message from the parent channel.';
  }

  async resolveReplyTarget(roomId: string, target: {seq?: number; messageId?: string}): Promise<string | null> {
    const id = "CASE WHEN kind='inbound' THEN source_id ELSE metadata->>'messageId' END";
    const result = await this.pool.query<{id: string}>(target.seq !== undefined
      ? `SELECT ${id} AS id FROM clungus_events WHERE room_id=$1 AND seq=$2 AND kind IN ('inbound','delivered')`
      : `SELECT $2::text AS id WHERE EXISTS (
          SELECT 1 FROM clungus_events WHERE room_id=$1 AND kind IN ('inbound','delivered') AND ${id}=$2
          UNION ALL SELECT 1 FROM clungus_discord_history WHERE message_id=$2 AND 'discord:'||channel_id=$1
          UNION ALL SELECT 1 FROM clungus_legacy_messages WHERE message_id=$2 AND 'discord:'||channel_id=$1)`,
    [roomId, target.seq ?? target.messageId]);
    const match = result.rows[0]?.id;
    return match && /^[1-9][0-9]{0,19}$/.test(match) ? match : null;
  }

  async finishTurn({roomId, cursor, text, replyToId,servedModel,sources,modelSource}: {roomId: string; cursor: number; text: string; replyToId?: string; servedModel?:string; sources?:number[]; modelSource?:ChatModelSource}): Promise<void> {
    await this.transaction(async db => {
      const room = await db.query<{ cursor: number }>(
        "SELECT cursor FROM clungus_rooms WHERE room_id = $1 FOR UPDATE", [roomId]);
      if (!room.rowCount) throw new Error("Unknown room");
      if (room.rows[0]!.cursor >= cursor) return;
      const event = await db.query(`SELECT 1 FROM clungus_events
        WHERE room_id = $1 AND seq = $2 AND kind IN ('job_result','inbound')
          AND metadata->>'recoveryContextOnly' IS DISTINCT FROM 'true'`, [roomId, cursor]);
      if (!event.rowCount) throw new Error("Invalid conversation cursor");
      await advanceRoomCursor(db,roomId,cursor);
      if (sources?.length) await db.query(`INSERT INTO clungus_turn_sources(room_id,seq,turn_cursor)
        SELECT room_id,seq,$2 FROM clungus_events WHERE room_id=$1 AND seq=ANY($3) AND kind='inbound'
        ON CONFLICT DO NOTHING`,[roomId,cursor,sources]);
      if (text.trim()) {
        // A model can send a progress update and repeat it as its final (possibly
        // targeted) reply. Reuse the original delivery, including its receipt or
        // ambiguous state. Only an unattempted send can still acquire a reply target.
        if (text.trim().length <= 2000) {
          const reused = await db.query(`UPDATE clungus_outbox
            SET turn_cursor=$2, reply_to_id=CASE WHEN state='pending' AND attempts=0 THEN $5 ELSE reply_to_id END
            WHERE id=(
              SELECT id FROM clungus_outbox WHERE room_id=$1 AND kind='send' AND turn_cursor IS NULL
                AND starts_with(update_key,$3) AND substr(update_key,length($3)+1) ~ '^[0-9]+/[0-9]+$'
                AND btrim(text, E' \\t\\n\\r') = btrim($4, E' \\t\\n\\r')
              ORDER BY id LIMIT 1
            )`, [roomId,cursor,`${roomId}/${cursor}/`,text,replyToId]);
          if (reused.rowCount) return;
        }
        await db.query(`INSERT INTO clungus_outbox (room_id,kind,text,turn_cursor,reply_to_id,served_model,model_source)
          SELECT $1,'send',part,$3,CASE WHEN n=1 THEN $4::text END,$5,$6::jsonb
          FROM unnest($2::text[]) WITH ORDINALITY AS chunks(part,n) ORDER BY n`,
          [roomId, chunks(text), cursor, replyToId,servedModel,modelSource]);
      }
    });
  }

  async lookupJob(roomId:string, jobId:string, latestAttempt=false) {
    const result = await this.pool.query<{jobId:string; status:string; detail:string; objective:string; updatedAt:Date; threadRoomId:string|null}>(`
      WITH RECURSIVE attempts(id,owner,depth) AS (
        SELECT job_id,room_id,0 FROM clungus_jobs WHERE (room_id=$1 OR thread_room_id=$1) AND job_id=$2
        UNION ALL SELECT j.job_id,j.room_id,a.depth+1 FROM attempts a
          JOIN clungus_jobs j ON (j.room_id=$1 OR j.thread_room_id=$1) AND j.retry_of=a.id WHERE $3::boolean
      ) SELECT j.job_id AS "jobId",j.status,left(j.detail,1200) AS detail,left(j.objective,1200) AS objective,j.updated_at AS "updatedAt",j.thread_room_id AS "threadRoomId"
        FROM attempts a JOIN clungus_jobs j ON j.room_id=a.owner AND j.job_id=a.id ORDER BY depth DESC LIMIT 1`,
      [roomId,jobId,latestAttempt]);
    return result.rows[0] ?? null;
  }

  async rejectJobGuidance(roomId:string, jobId:string, operationId:string, reason:"closing"|"full") {
    await this.transaction(async db => {
      await db.query("SELECT 1 FROM clungus_rooms WHERE room_id=$1 FOR UPDATE",[roomId]);
      const binding = await db.query('SELECT thread_room_id FROM clungus_jobs WHERE room_id=$1 AND job_id=$2',[roomId,jobId]);
      const destination = binding.rows[0]?.thread_room_id ?? roomId;
      const source = jobId + "/rejected/" + operationId;
      const exists = await db.query("SELECT 1 FROM clungus_events WHERE room_id=$1 AND kind='job_result' AND source_id=$2",[destination,source]);
      if (exists.rowCount) return;
      const detail = reason === "closing" ? "Guidance arrived while the job was closing." : "The job's steering queue is full.";
      await appendEvent(db,destination,"job_result",source,`Job ${jobId}`,JSON.stringify({jobId,operationId,guidance:"unapplied",detail}),{});
      await wake(db,destination);
    });
  }

  async jobState({roomId, jobId, objective, status, detail = "", retryOf, milestone, waitRound, threadRoomId}: JobState): Promise<void> {
    if (waitRound !== undefined && (!Number.isSafeInteger(waitRound) || waitRound < 0))
      throw new Error("The durable wait round must be a nonnegative integer.");
    await this.transaction(async db => {
      // Lock the room first, the same order used when recording a terminal event.
      await db.query("SELECT 1 FROM clungus_rooms WHERE room_id = $1 FOR UPDATE", [roomId]);
      const changed = await db.query(`INSERT INTO clungus_jobs (room_id,job_id,objective,status,detail,retry_of,thread_room_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (room_id,job_id) DO UPDATE
        SET objective=excluded.objective,status=excluded.status,detail=excluded.detail,updated_at=now()
        WHERE clungus_jobs.status IN ('running','waiting') AND (excluded.status<>'running' OR excluded.detail<>'')
          AND (clungus_jobs.objective,clungus_jobs.status,clungus_jobs.detail)
          IS DISTINCT FROM (excluded.objective,excluded.status,excluded.detail)
        RETURNING coalesce(thread_room_id,room_id) AS destination`, [roomId, jobId, objective, status, detail,retryOf,threadRoomId]);
      const destination = changed.rows[0]?.destination;
      if (changed.rowCount && !isForegroundHandoff(roomId,jobId)) await db.query(`INSERT INTO clungus_job_cards(room_id,job_id)
        SELECT room_id,$2 FROM clungus_rooms WHERE room_id=$1 AND route->>'guildId' IS NOT NULL
        ON CONFLICT (room_id,job_id) DO NOTHING`,[roomId,jobId]);
      if (changed.rowCount && status !== "running" && (status !== "waiting" || waitRound !== undefined)) {
        const source = status === "waiting" ? jobId + "/wait/" + waitRound : jobId;
        await appendEvent(db, destination, "job_result", source, `Job ${jobId}`,
          JSON.stringify({jobId, objective, status, detail}), status === "cancelled" ? {
            stopNotice: `Stopped the job “${excerpt(objective,180)}”.` + (detail && detail !== "Cancelled." ? " " + detail : "")
          } : {});
        await wake(db, destination);
      } else if (changed.rowCount && milestone && status === "running") {
        const source = jobId + "/milestone";
        const exists = await db.query("SELECT 1 FROM clungus_events WHERE room_id=$1 AND kind='job_result' AND source_id=$2",[destination,source]);
        if (!exists.rowCount) {
          await appendEvent(db,destination,"job_result",source,`Job ${jobId}`,JSON.stringify({jobId,status,detail}),{jobMilestone:true});
          await wake(db,destination);
        }
      }
    });
  }

  async loadJobContext(roomId: string, jobId: string): Promise<string> {
    return this.transaction(async db => {
      const job = await db.query("SELECT left(objective,3000) AS objective,status,left(detail,1000) AS detail FROM clungus_jobs WHERE room_id=$1 AND job_id=$2",
        [roomId, jobId]);
      const history = await db.query<HistoryEvent>(`SELECT ${eventColumns} FROM clungus_events
        WHERE room_id=$1 ORDER BY seq DESC LIMIT 32`, [roomId]);
      const header = `Room ${roomId}${await this.threadStarter(db, roomId)}\nJob ${jobId} ${excerpt(JSON.stringify(job.rows[0] ?? {}), 1500)}\nRecent history\n`;
      return header + recentContext(history.rows, 5900 - Buffer.byteLength(header));
    }, true);
  }

  async loadJobMemory(roomId: string, jobId: string) {
    return this.transaction(async db=>{
      const rooms = await authorizedRooms(db,roomId,this.admittedChannelIds,this.memoryGroups);
      const room = await db.query<{last_seq:number}>("SELECT last_seq FROM clungus_rooms WHERE room_id=$1",[roomId]);
      const job = await db.query<{objective:string}>("SELECT objective FROM clungus_jobs WHERE room_id=$1 AND job_id=$2",[roomId,jobId]);
      const latest = await db.query(`SELECT content,metadata->>'replyToId' AS reply FROM clungus_events WHERE room_id=$1
        AND kind='inbound' ORDER BY seq DESC LIMIT 4`, [roomId]);
      const query = [job.rows[0]?.objective,...latest.rows.map(row=>row.content)].filter(Boolean).join("\n");
      return assembleMemory(db,rooms,room.rows[0]!.last_seq,query.slice(0,6000),latest.rows.map(row=>row.reply).filter(Boolean),undefined,jobId);
    },true);
  }

  async nextCompaction(skipRooms: readonly string[] = []) {
    return this.transaction(db=>nextBatch(db,skipRooms),true);
  }

  async saveCompaction({roomId, fromSeq, throughSeq, text}: {roomId:string; fromSeq:number; throughSeq:number; text:string}) {
    if (!Number.isSafeInteger(fromSeq) || !Number.isSafeInteger(throughSeq) ||
      fromSeq < 1 || throughSeq < fromSeq || throughSeq-fromSeq >= 32 || !text.trim() ||
      Buffer.byteLength(text) > 32_000) throw new Error("Invalid compaction range or text");
    return this.transaction(async db=>{
      const room = await db.query<{cursor:number}>("SELECT cursor FROM clungus_rooms WHERE room_id=$1 FOR UPDATE",[roomId]);
      if (!room.rowCount || throughSeq > room.rows[0]!.cursor-32) throw new Error("Compaction covers unready events");
      const previous = await db.query<{start:number}>("SELECT COALESCE(max(through_seq),0)+1 AS start FROM clungus_compactions WHERE room_id=$1",[roomId]);
      if (previous.rows[0]!.start !== fromSeq) return false;
      await db.query("INSERT INTO clungus_compactions (room_id,from_seq,through_seq,summary) VALUES ($1,$2,$3,$4)",
        [roomId,fromSeq,throughSeq,text]);
      return true;
    });
  }

  async searchHistory(roomId: string, query: string, scope: "room"|"group" = "room"): Promise<string> {
    if (scope !== "room" && scope !== "group") throw new Error("Unknown history scope");
    return this.transaction(async db=>{
      const rooms = await authorizedRooms(db,roomId,this.admittedChannelIds,this.memoryGroups);
      const matches = await search(db,scope === "group" ? rooms : rooms.slice(0,1),query,scope === "group");
      return JSON.stringify(matches.map(({roomId,seq,kind,createdAt,authorName,content})=>({roomId,seq,kind,createdAt,authorName,excerpt:content})));
    },true);
  }

  async readAround(roomId:string,seq:number,radius=2,sourceRoomId=roomId): Promise<string> {
    return this.transaction(async db=>{
      const rooms = await authorizedRooms(db,roomId,this.admittedChannelIds,this.memoryGroups);
      return JSON.stringify({roomId:sourceRoomId,seq,events:await around(db,rooms,sourceRoomId,seq,radius)});
    },true);
  }

  async readHistory(roomId: string, before?: number, offset = 0, sourceRoomId = roomId): Promise<string> {
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("Invalid history offset");
    const events = await this.transaction(async db=>{
      if (sourceRoomId !== roomId) {
        const rooms = await authorizedRooms(db,roomId,this.admittedChannelIds,this.memoryGroups);
        if (sourceRoomId.startsWith("archive:")) return {rows:await archivePage(db,rooms,sourceRoomId,before)};
        if (!rooms.some(r=>r.room_id===sourceRoomId)) throw new Error("Source room is outside the memory scope");
      }
      return db.query<HistoryEvent>(`SELECT ${eventColumns} FROM clungus_events
        WHERE room_id=$1 AND ($2::integer IS NULL OR seq < $2) AND (room_id=$3 OR kind<>'job_result')
        ORDER BY seq DESC LIMIT 21`, [sourceRoomId,before,roomId]);
    },true);
    const first = events.rows[0];
    if (first) {
      const serialized = JSON.stringify(first);
      if (offset > 0 || Buffer.byteLength(serialized) > 6800) {
        if (offset >= serialized.length) throw new Error("History offset outside event");
        const text = serialized.slice(offset, offset + 1000);
        const nextOffset = offset + text.length < serialized.length ? offset + text.length : null;
        const nextBefore = nextOffset === null ? (events.rows.length > 1 ? first.seq : null) : first.seq + 1;
        return JSON.stringify({fragment: {seq: first.seq, offset, text}, nextBefore, nextOffset});
      }
    }
    let bytes = 0;
    const page: Array<(typeof events.rows)[number]> = [];
    for (const event of events.rows.slice(0, 20)) {
      bytes += Buffer.byteLength(JSON.stringify(event)) + 1;
      if (bytes > 6801) break;
      page.push(event);
    }
    const nextBefore = events.rows.length > page.length ? page.at(-1)!.seq : null;
    return JSON.stringify({events: page.reverse(), nextBefore, nextOffset: null});
  }

  async claim(kind?: OutboxItem["kind"]): Promise<OutboxItem | null> {
    return this.transaction(async db => {
      // A lost dispatcher may already have transmitted a leased send.
      if (kind !== "wake") {
        await db.query(`WITH expired AS (
          UPDATE clungus_outbox SET state='parked', last_error='Delivery lease expired', lease_until=NULL
          WHERE kind='send' AND state='leased' AND lease_until <= now() RETURNING room_id,turn_cursor
        ) UPDATE clungus_outbox o SET state='parked', last_error='Earlier part of reply was parked'
          FROM expired e WHERE o.room_id=e.room_id AND o.turn_cursor=e.turn_cursor AND o.state='pending'`);
      }
      const result = await db.query<Omit<OutboxItem,'attachment'> & {
        attachmentName: string | null; attachmentMimeType: string | null; attachmentData: Buffer | null;
      }>(`WITH candidate AS (
        SELECT o.id FROM clungus_outbox o WHERE
          ((o.state='pending' AND o.available_at <= now()) OR
           (o.kind='wake' AND o.state='leased' AND o.lease_until <= now()))
          AND ($2::text IS NULL OR o.kind=$2)
          AND (o.kind='wake' OR NOT EXISTS (
            SELECT 1 FROM clungus_control hold WHERE hold.scope IN ('global','room:' || o.room_id)))
          AND (o.kind='wake' OR NOT EXISTS (
            SELECT 1 FROM clungus_outbox predecessor WHERE predecessor.room_id=o.room_id
              AND predecessor.kind='send' AND predecessor.id < o.id
              AND predecessor.state IN ('leased','pending')))
        ORDER BY o.id FOR UPDATE OF o SKIP LOCKED LIMIT 1
      )
      UPDATE clungus_outbox o SET state='leased', attempts=attempts+1, lease_token=$1,
        lease_until=now()+interval '2 minutes'
      FROM candidate c, clungus_rooms r WHERE o.id=c.id AND r.room_id=o.room_id
      RETURNING o.id::text, o.kind, o.room_id AS "roomId", r.route, o.text, o.lease_token AS "leaseToken", o.reply_to_id AS "replyToId",
        o.attachment_name AS "attachmentName", o.attachment_mime AS "attachmentMimeType", o.attachment_data AS "attachmentData"`,
        [randomUUID(), kind]);
      const row = result.rows[0];
      if (!row) return null;
      const {attachmentName, attachmentMimeType, attachmentData, ...item} = row;
      return attachmentName && attachmentMimeType && attachmentData
        ? {...item, attachment: {name:attachmentName, mimeType:attachmentMimeType, data:Buffer.from(attachmentData)}}
        : item;
    });
  }

  async ack(item: OutboxItem, messageId?: string): Promise<void> {
    await this.transaction(async db => {
      // finishTurn can adopt this send while recording the turn. Both writers
      // lock the room before the outbox row and its delivered event.
      if (item.kind === "send") await db.query("SELECT 1 FROM clungus_rooms WHERE room_id=$1 FOR UPDATE", [item.roomId]);
      await acknowledgeOutbox(db,item.id,item.leaseToken,messageId);
    });
  }

  async confirmDiscordSend(route:Route, nonce:string, messageId:string):Promise<void> {
    await this.transaction(async db => {
      const roomId = 'discord:'+route.channelId;
      const room = await db.query(`SELECT 1 FROM clungus_rooms WHERE room_id=$1 AND route->>'channelId'=$2
        AND (route->>'guildId') IS NOT DISTINCT FROM $3 AND (route->>'parentId') IS NOT DISTINCT FROM $4
        FOR UPDATE`,[roomId,route.channelId,route.guildId,route.parentId]);
      if (!room.rowCount) return;
      const attempts = await db.query<{id:string}>(`SELECT id::text FROM clungus_outbox
        WHERE room_id=$1 AND kind='send' AND attempts>0 AND state<>'done'`,[roomId]);
      const match = attempts.rows.find(row=>discordDeliveryNonce(route.channelId,row.id) === nonce);
      if (match) await acknowledgeOutbox(db,match.id,null,messageId);
    });
  }

  async fail(item: OutboxItem, error: string, ambiguous: boolean): Promise<boolean> {
    const result = await this.pool.query<{recorded:boolean}>(`WITH failed AS (UPDATE clungus_outbox SET
      state=CASE WHEN kind='send' AND ($4 OR attempts >= 8) THEN 'parked' ELSE 'pending' END,
      available_at=now() + interval '1 second' * power(2,least(attempts,8)),
      last_error=left($3,2048), lease_until=NULL, lease_token=NULL
      WHERE id=$1 AND lease_token=$2 AND state='leased' RETURNING room_id,turn_cursor,state
    ), held AS (UPDATE clungus_outbox o SET state='parked', last_error='Earlier part of reply was parked'
      FROM failed f WHERE f.state='parked' AND o.room_id=f.room_id AND o.turn_cursor=f.turn_cursor
        AND o.state='pending')
      SELECT EXISTS (SELECT 1 FROM failed) AS recorded`, [item.id, item.leaseToken, error, ambiguous]);
    return result.rows[0]!.recorded;
  }
}
