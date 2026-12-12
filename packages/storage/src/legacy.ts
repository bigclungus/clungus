import type { PoolClient } from "pg";
import type { MemorySource } from "../../workflows/src/room-memory.js";

// The old archive contains no guild or Discord permission metadata. A grant
// is an operator's audience decision, independent of gateway admission.
export const legacySchema = `
CREATE SEQUENCE IF NOT EXISTS clungus_legacy_reply_seq AS integer START WITH 1000000000;
CREATE TABLE IF NOT EXISTS clungus_legacy_messages (
  seq integer PRIMARY KEY CHECK (seq > 0),
  message_id text UNIQUE,
  channel_id text,
  author_name text NOT NULL,
  content text NOT NULL,
  source_ts text NOT NULL,
  created_at timestamptz NOT NULL,
  provenance text NOT NULL
);
CREATE INDEX IF NOT EXISTS clungus_legacy_room_time ON clungus_legacy_messages(channel_id, created_at, seq);
CREATE INDEX IF NOT EXISTS clungus_legacy_bucket_time ON clungus_legacy_messages
  ((coalesce(nullif(channel_id,''),'unattributed')), created_at, seq);
CREATE INDEX IF NOT EXISTS clungus_legacy_terms ON clungus_legacy_messages USING gin(to_tsvector('simple', content));
CREATE OR REPLACE VIEW clungus_legacy_attributed AS
  SELECT m.*, CASE WHEN author_name='The Second Clungus' THEN 'Clungus' ELSE author_name END AS sender_name,
    author_name IN ('Clungus','The Second Clungus') AS historical_self
  FROM clungus_legacy_messages m;
CREATE TABLE IF NOT EXISTS clungus_legacy_grants (
  room_id text NOT NULL CHECK (room_id ~ '^discord:[0-9]{15,22}$'),
  channel_id text NOT NULL CHECK (channel_id ~ '^[0-9]{15,22}$' OR channel_id='unattributed'),
  reason text NOT NULL CHECK (length(trim(reason)) > 0),
  granted_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (room_id, channel_id)
);`;

const stop = new Set("a an and are as at be by can do did does for from had has have how i in is it me of on or our that the their them then there this to was we what when where which who why with would you your".split(" "));
const bucket = "coalesce(nullif(m.channel_id,''),'unattributed')";
const grant = `EXISTS (SELECT 1 FROM clungus_legacy_grants g
  WHERE g.room_id=ANY($1::text[]) AND g.channel_id=${bucket})`;
export async function authorizedLegacyRoomIds(db: PoolClient, roomId: string, grantRoomIds: readonly string[]=[]): Promise<string[]> {
  const result = await db.query<{id:string}>(`SELECT DISTINCT 'archive:'||channel_id AS id
    FROM clungus_legacy_grants WHERE room_id=ANY($1::text[]) ORDER BY id`, [[roomId,...grantRoomIds]]);
  return result.rows.map(row => row.id);
}
function fields(whole: boolean) {
  return `'archive:'||${bucket} AS "roomId",m.seq,m.sender_name AS "authorName",
    ${whole ? "m.content" : "left(m.content,1200)"} AS content,
    ${whole ? "false" : "length(m.content)>1200"} AS truncated,m.source_ts AS "createdAt",
    'archive' AS kind,coalesce(m.message_id,'sqlite:'||m.seq::text) AS "sourceId",
    jsonb_build_object('source',m.provenance,'originalMessageId',m.message_id,
      'archiveRow',m.seq,'channelId',m.channel_id,'originalAuthorName',m.author_name,'historicalSelf',m.historical_self) AS metadata`;
}

export async function selectLegacyEvidence(db: PoolClient, roomId: string, query: string, limit = 6, grantRoomIds: readonly string[]=[]): Promise<MemorySource[]> {
  const words = [...new Set((query.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [])
    .filter(word => word.length >= 2 && !stop.has(word)))].slice(0, 16);
  if (!words.length) return [];
  const result = await db.query<MemorySource>(`
    WITH q AS (SELECT websearch_to_tsquery('simple',$2) AS terms)
    SELECT ${fields(false)} FROM clungus_legacy_attributed m CROSS JOIN q
    WHERE ${grant} AND to_tsvector('simple',m.content) @@ q.terms
    ORDER BY ts_rank_cd(to_tsvector('simple',m.content),q.terms) DESC,m.created_at DESC,m.seq DESC
    LIMIT $3`, [[roomId,...grantRoomIds],words.join(" OR "),Math.max(1,Math.min(24,limit))]);
  return result.rows;
}

export async function readLegacyAround(db: PoolClient, roomId: string, archiveId: string, seq: number, radius = 2, grantRoomIds: readonly string[]=[]): Promise<MemorySource[]> {
  const channel = /^archive:(\d{15,22}|unattributed)$/.exec(archiveId)?.[1];
  if (!channel || !Number.isSafeInteger(seq) || !Number.isSafeInteger(radius) || radius < 0) return [];
  const before = Math.min(radius, 8);
  const result = await db.query<MemorySource>(`
    WITH focus AS (SELECT m.created_at,m.seq FROM clungus_legacy_messages m WHERE ${grant} AND ${bucket}=$2 AND m.seq=$3),
    neighbours AS (
      (SELECT n.seq FROM clungus_legacy_messages n,focus f WHERE coalesce(nullif(n.channel_id,''),'unattributed')=$2 AND
        (n.created_at,n.seq)<(f.created_at,f.seq) ORDER BY n.created_at DESC,n.seq DESC LIMIT $4)
      UNION ALL
      (SELECT n.seq FROM clungus_legacy_messages n,focus f WHERE coalesce(nullif(n.channel_id,''),'unattributed')=$2 AND
        (n.created_at,n.seq)>=(f.created_at,f.seq) ORDER BY n.created_at,n.seq LIMIT $5)
    )
    SELECT ${fields(true)} FROM clungus_legacy_attributed m JOIN neighbours USING (seq)
    ORDER BY m.created_at,m.seq`, [[roomId,...grantRoomIds],channel,seq,before,before+1]);
  return result.rows;
}

export async function readLegacyPage(db: PoolClient, roomId: string, archiveId: string, before?: number, grantRoomIds: readonly string[]=[]): Promise<MemorySource[]> {
  const bucketId = /^archive:(\d{15,22}|unattributed)$/.exec(archiveId)?.[1];
  if (!bucketId || (before !== undefined && !Number.isSafeInteger(before))) return [];
  const rows = await db.query<MemorySource>(`SELECT ${fields(true)} FROM clungus_legacy_attributed m
    WHERE ${grant} AND ${bucket}=$2 AND ($3::bigint IS NULL OR m.seq<$3)
    ORDER BY m.seq DESC LIMIT 21`,[[roomId,...grantRoomIds],bucketId,before ?? null]);
  return rows.rows;
}
