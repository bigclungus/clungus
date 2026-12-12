import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import type { Readable } from "node:stream";
import { createGunzip } from "node:zlib";
import { Pool, type PoolClient } from "pg";
import { legacySchema } from "../../storage/src/legacy.js";

const source = "ubuntu/discord-history.db:messages";
const snowflake = /^\d{15,22}$/;
const fields = ["seq", "message_id", "channel_id", "author_name", "source_ts", "content", "provenance"] as const;
type Row = [number, string|null, string|null, string, string, string, string];

// U+2028 and U+2029 occur inside original messages and are valid in JSON
// string literals. Node readline would split both into separate records.
async function* jsonLines(stream: Readable) {
  let pending = "";
  for await (const chunk of stream.setEncoding("utf8")) {
    const parts = (pending + chunk).split("\n");
    pending = parts.pop()!;
    for (const part of parts) yield part.replace(/\r$/, "");
  }
  if (pending) yield pending;
}

async function importSnapshot(file: string, db?: PoolClient) {
  if (db) await db.query(`CREATE TEMP TABLE imported (seq integer PRIMARY KEY,message_id text UNIQUE,
    channel_id text,author_name text,source_ts text,content text,provenance text) ON COMMIT DROP`);
  const input = createReadStream(file);
  const stream = file.endsWith(".gz") ? input.pipe(createGunzip()) : input;
  input.on("error", error => stream.destroy(error));
  let expected: number | undefined;
  let count = 0, lastSeq = 0, syntheticIds = 0, unidentifiedRooms = 0, verifiedReplies = 0;
  let digest: string | undefined;
  const hash = createHash("sha256");
  const channels = new Set<string>();
  let batch: Row[] = [];
  const flush = async () => {
    if (!db || !batch.length) return;
    const docs = batch.map(row => Object.fromEntries(fields.map((field, i) => [field,row[i]])));
    await db.query(`INSERT INTO imported
      SELECT seq,message_id,channel_id,author_name,source_ts,content,provenance
      FROM jsonb_to_recordset($1::jsonb) x(seq integer,message_id text,channel_id text,author_name text,source_ts text,content text,provenance text)`,
      [JSON.stringify(docs)]);
    batch = [];
  };
  try {
    for await (const line of jsonLines(stream)) {
      const value = JSON.parse(line);
      if (expected === undefined) {
        if (value?.format !== "clungus-discord-archive-v1" || value.source !== source ||
            !Number.isSafeInteger(value.rows) || value.rows < 0) throw Error("Unrecognized archive header");
        expected = value.rows;
      } else if (digest !== undefined) {
        throw Error("Extra data after archive trailer");
      } else if (Array.isArray(value)) {
        const [seq,id,channel,author,ts,content,receipt] = value;
        const base = value.length === 6 && seq < 1000000000;
        const reply = value.length === 7 && seq >= 1000000000 && typeof receipt === "string" &&
          /^ubuntu\/claude:discord-reply\/[0-9a-f-]{36}\/[a-zA-Z0-9_-]+$/.test(receipt) &&
          typeof id === "string" && snowflake.test(id) && typeof channel === "string" && snowflake.test(channel) &&
          author === "The Second Clungus";
        if ((!base && !reply) || !Number.isSafeInteger(seq) || seq <= lastSeq || seq > 2147483647 ||
            (id !== null && typeof id !== "string") || (channel !== null && typeof channel !== "string") ||
            typeof author !== "string" || typeof content !== "string" || typeof ts !== "string" ||
            !Number.isFinite(Date.parse(ts))) throw Error(`Invalid archive record at line ${count+2}`);
        hash.update(line + "\n");
        count++;
        lastSeq = seq;
        if (id && !snowflake.test(id)) syntheticIds++;
        if (channel) channels.add(channel);
        else unidentifiedRooms++;
        if (reply) verifiedReplies++;
        if (db) batch.push([seq,id,channel,author,ts,content,reply ? receipt : source]);
        if (batch.length === 250) await flush();
      } else {
        digest = hash.digest("hex");
        if (value?.sha256 !== digest || value.rows !== count || count !== expected) throw Error("Archive trailer mismatch");
      }
    }
    if (!digest) throw Error("Archive ended before its verified trailer");
    await flush();
    let inserted = 0;
    if (db) {
      // A different snapshot using the same ID must be examined before overwriting evidence.
      const changed = await db.query(`SELECT i.seq FROM imported i JOIN clungus_legacy_messages m USING(seq)
        WHERE i.seq<1000000000 AND (i.message_id,i.channel_id,i.author_name,i.source_ts,i.content) IS DISTINCT FROM
              (m.message_id,m.channel_id,m.author_name,m.source_ts,m.content) LIMIT 1`);
      if (changed.rowCount) throw Error(`Archive record ${changed.rows[0].seq} conflicts with the existing original`);
      const added = await db.query(`INSERT INTO clungus_legacy_messages
        (seq,message_id,channel_id,author_name,source_ts,content,created_at,provenance)
        SELECT seq,message_id,channel_id,author_name,source_ts,content,source_ts::timestamptz,provenance
        FROM imported i WHERE seq<1000000000 AND NOT EXISTS
          (SELECT 1 FROM clungus_discord_history h WHERE h.message_id=i.message_id)
        ON CONFLICT(seq) DO NOTHING`);
      const replies = await db.query(`INSERT INTO clungus_legacy_messages
        (seq,message_id,channel_id,author_name,source_ts,content,created_at,provenance)
        SELECT nextval('clungus_legacy_reply_seq'),i.message_id,i.channel_id,i.author_name,i.source_ts,
          i.content,i.source_ts::timestamptz,i.provenance FROM imported i
        WHERE i.seq>=1000000000 AND NOT EXISTS (SELECT 1 FROM clungus_legacy_messages m WHERE m.message_id=i.message_id)
          AND NOT EXISTS (SELECT 1 FROM clungus_discord_history h WHERE h.message_id=i.message_id)
        ORDER BY i.seq`);
      inserted = (added.rowCount ?? 0)+(replies.rowCount ?? 0);
    }
    return {records:count,channels:channels.size,syntheticIds,unidentifiedRooms,verifiedReplies,sha256:digest,inserted};
  } finally {
    stream.destroy();
    input.destroy();
  }
}

async function changeAccess(db: PoolClient, file: string, mode: "grant" | "revoke") {
  const items: unknown = JSON.parse(await readFile(file,"utf8"));
  if (!Array.isArray(items) || !items.length) throw Error("Expected a nonempty array of access decisions");
  for (const item of items) {
    if (!item || typeof item !== "object" || typeof item.roomId !== "string" ||
        !/^discord:\d{15,22}$/.test(item.roomId) ||
        !(item.channelIds === "all-present" || (Array.isArray(item.channelIds) && item.channelIds.length &&
        item.channelIds.every((id: unknown) => typeof id === "string" && (snowflake.test(id) || id === "unattributed")))) ||
        (mode === "grant" && (typeof item.reason !== "string" || !item.reason.trim()))) throw Error("Invalid access decision");
    const ids = item.channelIds === "all-present"
      ? (await db.query<{id:string}>(`SELECT DISTINCT coalesce(nullif(channel_id,''),'unattributed') AS id FROM clungus_legacy_messages`)).rows.map(row=>row.id)
      : [...new Set(item.channelIds as string[])];
    if (mode === "revoke") {
      await db.query("DELETE FROM clungus_legacy_grants WHERE room_id=$1 AND channel_id=ANY($2::text[])", [item.roomId,ids]);
      continue;
    }
    const known = await db.query("SELECT 1 FROM clungus_rooms WHERE room_id=$1 AND route->>'guildId' IS NOT NULL", [item.roomId]);
    if (!known.rowCount) throw Error(`Unknown live guild room ${item.roomId}`);
    const saved = await db.query(`INSERT INTO clungus_legacy_grants(room_id,channel_id,reason)
      SELECT DISTINCT $1,coalesce(nullif(channel_id,''),'unattributed'),$3 FROM clungus_legacy_messages
      WHERE coalesce(nullif(channel_id,''),'unattributed')=ANY($2::text[])
      ON CONFLICT(room_id,channel_id) DO UPDATE SET reason=EXCLUDED.reason`,[item.roomId,ids,item.reason]);
    if (saved.rowCount !== ids.length) throw Error("One or more source channels do not exist in the archive");
  }
  return {operation:mode,decisions:items.length};
}

async function main() {
  const [action,file,...extra] = process.argv.slice(2);
  if (!file || extra.length || !["inspect","import","grant","revoke"].includes(action!)) {
    throw Error("Usage: legacy-archive.js inspect|import SNAPSHOT[.gz], or grant|revoke DECISIONS.json");
  }
  if (action === "inspect") return console.log(JSON.stringify(await importSnapshot(file)));
  if (!process.env.DATABASE_URL) throw Error("Set the operator DATABASE_URL");
  const pool = new Pool({connectionString:process.env.DATABASE_URL, max:1});
  try {
    const db = await pool.connect();
    try {
      await db.query("BEGIN");
      // Share Store.init's schema lock with other imports and grant changes.
      await db.query("SELECT pg_advisory_xact_lock(813190127)");
      await db.query(legacySchema);
      const result = action === "import" ? await importSnapshot(file,db) : await changeAccess(db,file,action as "grant"|"revoke");
      await db.query("COMMIT");
      console.log(JSON.stringify(result));
    } catch (error) {
      await db.query("ROLLBACK");
      throw error;
    } finally { db.release(); }
  } finally { await pool.end(); }
}

main().catch(error => { console.error(error instanceof Error ? error.message : "Archive operation failed"); process.exitCode=1; });
