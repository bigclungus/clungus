import type { PoolClient } from "pg";
import type { MemorySource } from "../../workflows/src/room-memory.js";

export function legacyBucketSql(alias?: "m") {
  const p = alias ? alias + "." : "";
  return `coalesce(${p}archive_bucket,nullif(${p}channel_id,''),'unattributed')`;
}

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
);
CREATE TABLE IF NOT EXISTS clungus_discord_history (
  seq integer PRIMARY KEY DEFAULT nextval('clungus_legacy_reply_seq') CHECK (seq > 0),
  message_id text NOT NULL UNIQUE,
  channel_id text NOT NULL CHECK (channel_id ~ '^[0-9]{15,22}$'),
  author_name text NOT NULL,
  content text NOT NULL,
  source_ts text NOT NULL,
  created_at timestamptz NOT NULL,
  provenance text NOT NULL,
  archive_bucket text NOT NULL CHECK (archive_bucket='discord:'||channel_id),
  source_metadata jsonb CHECK (source_metadata IS NULL OR jsonb_typeof(source_metadata)='object')
);
CREATE INDEX IF NOT EXISTS clungus_discord_history_bucket_time ON clungus_discord_history
  ((${legacyBucketSql()}),created_at,seq);
CREATE INDEX IF NOT EXISTS clungus_discord_history_terms ON clungus_discord_history USING gin(to_tsvector('simple',content));
CREATE OR REPLACE VIEW clungus_archive_sources AS
  SELECT m.*,NULL::text AS archive_bucket,NULL::jsonb AS source_metadata FROM clungus_legacy_attributed m
  UNION ALL
  SELECT seq,message_id,channel_id,author_name,content,source_ts,created_at,provenance,
    CASE WHEN source_metadata->'historicalSelf'='true'::jsonb THEN 'Clungus' ELSE author_name END AS sender_name,
    coalesce(source_metadata->'historicalSelf'='true'::jsonb,false) AS historical_self,archive_bucket,source_metadata
  FROM clungus_discord_history;`;

const stop = new Set("a an and are as at be by can do did does for from had has have how i in is it me of on or our that the their them then there this to was we what when where which who why with would you your".split(" "));
const bucket = legacyBucketSql("m");
const archiveAddress = /^archive:((?:discord:)?\d{15,22}|unattributed)$/;
const grant = `(m.archive_bucket=ANY($1::text[]) OR
  (m.archive_bucket IS NULL AND EXISTS (SELECT 1 FROM clungus_legacy_grants g
   WHERE g.room_id=ANY($1::text[]) AND g.channel_id=${bucket})))`;
export async function authorizedLegacyRoomIds(db: PoolClient, roomId: string, grantRoomIds: readonly string[]=[]): Promise<string[]> {
  const result = await db.query<{id:string}>(`SELECT 'archive:'||channel_id AS id
    FROM clungus_legacy_grants WHERE room_id=ANY($1::text[])
    UNION SELECT 'archive:'||scope AS id FROM unnest($1::text[]) s(scope)
    WHERE EXISTS (SELECT 1 FROM clungus_discord_history m WHERE ${bucket}=scope AND m.archive_bucket=scope)
    ORDER BY id`, [[roomId,...grantRoomIds]]);
  return result.rows.map(row => row.id);
}
function fields(whole: boolean, fullMetadata = false) {
  const metadata = fullMetadata ? "coalesce(m.source_metadata,'{}'::jsonb)" : `jsonb_strip_nulls(jsonb_build_object(
    'authorId',m.source_metadata->'authorId','replyToId',m.source_metadata->'reference'->'message_id',
    'replyChannelId',m.source_metadata->'reference'->'channel_id','editedAt',m.source_metadata->'editedAt',
    'attachments',(SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object('id',file->>'id',
      'name',left(file->>'filename',120),'url',left(file->>'url',480))) ORDER BY ord)
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(m.source_metadata->'attachments')='array'
        THEN m.source_metadata->'attachments' ELSE '[]'::jsonb END) WITH ORDINALITY a(file,ord) WHERE ord<=3)))`;
  return `'archive:'||${bucket} AS "roomId",m.seq,m.sender_name AS "authorName",
    ${whole ? "m.content" : "left(m.content,1200)"} AS content,
    ${whole ? "false" : "length(m.content)>1200"} AS truncated,m.source_ts AS "createdAt",
    'archive' AS kind,coalesce(m.message_id,'sqlite:'||m.seq::text) AS "sourceId",
    ${metadata} || jsonb_build_object('source',m.provenance,'originalMessageId',m.message_id,
      'archiveRow',m.seq,'channelId',m.channel_id,'originalAuthorName',coalesce(m.source_metadata->>'authorDisplayName',m.author_name),
      'historicalSelf',m.historical_self) || CASE WHEN m.archive_bucket IS NOT NULL
      THEN jsonb_build_object('archiveBucket',m.archive_bucket) ELSE '{}'::jsonb END AS metadata`;
}

export interface DiscordReference {channelId: string; messageId: string; reason: string}

export async function legacyReferences(db: PoolClient, grantRoomIds: string[], targets: DiscordReference[], asOf?: Date) {
  if (!targets.length) return [];
  return (await db.query<MemorySource>(`SELECT ${fields(false)},t.reason
    FROM unnest($2::text[],$3::text[],$4::text[]) WITH ORDINALITY t(channel_id,message_id,reason,n)
    JOIN clungus_archive_sources m ON m.message_id=t.message_id AND m.channel_id=t.channel_id
    WHERE ${grant} AND ($5::timestamptz IS NULL OR m.created_at <= $5)
    ORDER BY t.n`,[grantRoomIds,targets.map(t=>t.channelId),targets.map(t=>t.messageId),targets.map(t=>t.reason),asOf])).rows;
}

export async function selectLegacyEvidence(db: PoolClient, roomId: string, query: string, limit = 6,
  grantRoomIds: readonly string[]=[], ownSupplementOnly = false): Promise<MemorySource[]> {
  const words = [...new Set((query.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [])
    .filter(word => word.length >= 2 && !stop.has(word)))].slice(0, 16);
  if (!words.length) return [];
  const result = await db.query<MemorySource>(`
    WITH q AS (SELECT websearch_to_tsquery('simple',$2) AS terms)
    SELECT ${fields(false)} FROM clungus_archive_sources m CROSS JOIN q
    WHERE ${ownSupplementOnly ? "m.archive_bucket=ANY($1::text[]) AND " + bucket + "=ANY($1::text[])" : grant}
      AND to_tsvector('simple',m.content) @@ q.terms
    ORDER BY ts_rank_cd(to_tsvector('simple',m.content),q.terms) DESC,m.created_at DESC,m.seq DESC
    LIMIT $3`, [ownSupplementOnly ? [roomId] : [roomId,...grantRoomIds],words.join(" OR "),Math.max(1,Math.min(24,limit))]);
  return result.rows;
}

export async function readLegacyAround(db: PoolClient, roomId: string, archiveId: string, seq: number, radius = 2, grantRoomIds: readonly string[]=[]): Promise<MemorySource[]> {
  const channel = archiveAddress.exec(archiveId)?.[1];
  if (!channel || !Number.isSafeInteger(seq) || !Number.isSafeInteger(radius) || radius < 0) return [];
  const before = Math.min(radius, 8);
  const channelId = channel.replace(/^discord:/,"");
  const siblings = channelId === "unattributed" ? [channelId] : [channelId,`discord:${channelId}`];
  const result = await db.query<MemorySource>(`
    WITH focus AS (SELECT m.created_at,m.seq FROM clungus_archive_sources m WHERE ${grant} AND ${bucket}=$2 AND m.seq=$3),
    neighbours AS (
      (SELECT m.seq,${bucket} AS bucket FROM clungus_archive_sources m,focus f
        WHERE ${bucket}=ANY($6::text[]) AND ${grant} AND (m.created_at,m.seq,${bucket})<(f.created_at,f.seq,$2)
        ORDER BY m.created_at DESC,m.seq DESC,bucket DESC LIMIT $4)
      UNION ALL
      (SELECT m.seq,${bucket} AS bucket FROM clungus_archive_sources m,focus f
        WHERE ${bucket}=ANY($6::text[]) AND ${grant} AND (m.created_at,m.seq,${bucket})>=(f.created_at,f.seq,$2)
        ORDER BY m.created_at,m.seq,bucket LIMIT $5)
    )
    SELECT ${fields(true)} FROM clungus_archive_sources m JOIN neighbours n ON n.seq=m.seq AND n.bucket=${bucket}
    ORDER BY m.created_at,m.seq,n.bucket`, [[roomId,...grantRoomIds],channel,seq,before,before+1,siblings]);
  return result.rows;
}

export async function readLegacyPage(db: PoolClient, roomId: string, archiveId: string, before?: number, grantRoomIds: readonly string[]=[]): Promise<MemorySource[]> {
  const bucketId = archiveAddress.exec(archiveId)?.[1];
  if (!bucketId || (before !== undefined && !Number.isSafeInteger(before))) return [];
  const rows = await db.query<MemorySource>(`SELECT ${fields(true,true)} FROM clungus_archive_sources m
    WHERE ${grant} AND ${bucket}=$2 AND ($3::bigint IS NULL OR m.seq<$3)
    ORDER BY m.seq DESC LIMIT 21`,[[roomId,...grantRoomIds],bucketId,before ?? null]);
  return rows.rows;
}
