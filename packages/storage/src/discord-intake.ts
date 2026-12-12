import type { PoolClient } from "pg";
import type { InboundMessage, Route } from "../../core/src/types.js";
import { randomUUID } from "node:crypto";

const discordEpoch = 1420070400000n;
const maxSnowflake = (1n << 64n) - 1n;

function snowflake(id: string): bigint {
  if (!/^(0|[1-9]\d{0,19})$/.test(id) || BigInt(id)>maxSnowflake) throw new Error("Invalid Discord snowflake");
  return BigInt(id);
}

export function initialFloor(iso: string): bigint {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) throw new Error("Invalid Discord recovery start date");
  const elapsed = BigInt(ms)-discordEpoch;
  if (elapsed <= 0n) return 0n;
  const exclusive = (elapsed << 22n)-1n;
  if (exclusive > maxSnowflake) throw new Error("Discord start date is outside snowflake range");
  return exclusive;
}

export function floorDate(exclusive: bigint): Date {
  return new Date(Number(discordEpoch + ((exclusive+1n) >> 22n)));
}

export async function lockDiscordRoom(db: PoolClient, room: string, route: Route): Promise<void> {
  await db.query(`INSERT INTO clungus_rooms (room_id,route) VALUES ($1,$2)
    ON CONFLICT (room_id) DO UPDATE SET route=clungus_rooms.route || excluded.route
    WHERE clungus_rooms.route IS DISTINCT FROM clungus_rooms.route || excluded.route`, [room,JSON.stringify(route)]);
  await db.query("SELECT 1 FROM clungus_rooms WHERE room_id=$1 FOR UPDATE", [room]);
}

/** The first observed message in a thread may be a caret pointing at earlier
 * missing messages. All threads under the admission share its initial floor. */
export async function enrollAdmission(db: PoolClient, admittedId: string, floor: bigint): Promise<bigint> {
  const enrolled = await db.query(`INSERT INTO clungus_discord_admissions (admitted_id,baseline) VALUES ($1,$2)
    ON CONFLICT DO NOTHING RETURNING 1`, [admittedId,floor.toString()]);
  if (enrolled.rowCount) {
    await db.query(`UPDATE clungus_discord_admissions SET baseline=least(baseline,(
      SELECT min(e.source_id::numeric)-1
      FROM clungus_rooms r JOIN clungus_events e ON e.room_id=r.room_id
      WHERE (r.room_id='discord:' || $1 OR r.route->>'parentId'=$1)
        AND e.kind='inbound' AND e.source_id ~ '^[1-9][0-9]{0,19}$'
    )) WHERE admitted_id=$1`, [admittedId]);
  }
  const result = await db.query<{baseline:string}>("SELECT baseline::text FROM clungus_discord_admissions WHERE admitted_id=$1",[admittedId]);
  return BigInt(result.rows[0]!.baseline);
}

export async function recoveryStart(db: PoolClient, channelId: string, admittedId: string, floor: bigint): Promise<string> {
  const baseline = await enrollAdmission(db,admittedId,floor);
  await db.query(`INSERT INTO clungus_discord_recovery (channel_id,through_id) VALUES ($1,$2)
    ON CONFLICT DO NOTHING`, [channelId,baseline.toString()]);
  const result = await db.query<{id:string}>("SELECT through_id::text AS id FROM clungus_discord_recovery WHERE channel_id=$1",[channelId]);
  return result.rows[0]!.id;
}

/** Quiet rows following a live turn can become eligible for compaction as soon as
 * that turn commits, even when no subsequent chat message arrives. */
export async function advanceRoomCursor(db: PoolClient, room: string, handled?: number): Promise<void> {
  await db.query(`UPDATE clungus_rooms r SET cursor=CASE WHEN EXISTS (
    SELECT 1 FROM clungus_events e WHERE e.room_id=r.room_id AND e.seq>coalesce($2,r.cursor)
      AND e.metadata->>'recoveryContextOnly'='true'
  ) THEN coalesce((
    SELECT min(e.seq)-1 FROM clungus_events e WHERE e.room_id=r.room_id AND e.seq>coalesce($2,r.cursor)
      AND e.kind IN ('inbound','job_result') AND e.metadata->>'recoveryContextOnly' IS DISTINCT FROM 'true'
  ),r.last_seq) ELSE coalesce($2,r.cursor) END WHERE r.room_id=$1`, [room,handled]);
}

export async function recoverBatch(db: PoolClient, channelId: string, throughId: string,
  messages: InboundMessage[], contextOnly: boolean): Promise<void> {
  const through = snowflake(throughId);
  const unique = new Map<string,InboundMessage>();
  for (const msg of messages) {
    const id = snowflake(msg.id);
    if (msg.route.channelId !== channelId || id === 0n || id > through) {
      throw new Error("Discord message is outside its recovery channel or checkpoint");
    }
    unique.set(msg.id,msg);
  }
  const checkpoint = await db.query(`UPDATE clungus_discord_recovery SET through_id=greatest(through_id,$2)
    WHERE channel_id=$1 RETURNING 1`, [channelId,throughId]);
  if (!checkpoint.rowCount) throw new Error("Enroll the Discord channel before ingesting recovery pages");
  if (!unique.size) return;
  const ordered = [...unique.values()].sort((a,b)=>a.id.length-b.id.length || (a.id<b.id ? -1 : a.id>b.id ? 1 : 0));
  const room = `discord:${channelId}`;
  const recoveryBatch = randomUUID();
  await lockDiscordRoom(db,room,ordered.at(-1)!.route);
  const data = ordered.map(msg=>({
    id:msg.id, content:msg.content, author:msg.authorName, created:msg.createdAt,
    metadata:{authorId:msg.authorId, replyToId:msg.replyToId, addressedToClungus:msg.addressedToClungus,
      attachments:msg.attachments, recoveredFromDiscord:true,recoveryBatch},
  }));
  const added = await db.query(`WITH missing AS MATERIALIZED (
    SELECT p.*, row_number() OVER (ORDER BY p.id::numeric)::integer AS n
    FROM jsonb_to_recordset($2::jsonb) p(id text,content text,author text,created timestamptz,metadata jsonb)
    WHERE NOT EXISTS (SELECT 1 FROM clungus_events e WHERE e.room_id=$1 AND e.kind='inbound' AND e.source_id=p.id)
  ), room AS (
    UPDATE clungus_rooms SET last_seq=last_seq+(SELECT count(*) FROM missing)
    WHERE room_id=$1 RETURNING last_seq
  ) INSERT INTO clungus_events(room_id,seq,kind,source_id,author_name,content,metadata,created_at)
    SELECT $1,room.last_seq-(SELECT count(*) FROM missing)+m.n,'inbound',m.id,m.author,m.content,
      m.metadata || jsonb_build_object('recoveryContextOnly',$3::boolean OR m.n <= (SELECT count(*) FROM missing)-8),m.created
    FROM missing m,room ORDER BY m.n`, [room,JSON.stringify(data),contextOnly]);
  if (!added.rowCount) return;
  await advanceRoomCursor(db,room);
  if (!contextOnly) await db.query("INSERT INTO clungus_outbox (room_id,kind,text) VALUES ($1,'wake','')",[room]);
}
