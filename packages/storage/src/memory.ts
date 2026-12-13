import type { PoolClient } from "pg";
import type { Route } from "../../core/src/types.js";
import { automaticRecentRows, type MemorySource, type RoomMemory } from "../../workflows/src/room-memory.js";
import { authorizedLegacyRoomIds, legacyReferences, readLegacyAround, readLegacyPage, selectLegacyEvidence, type DiscordReference } from "./legacy.js";
import { semanticMatches } from "./semantic.js";

export type MemoryGroups = Readonly<Record<string, readonly string[]>>;

export interface CompactionBatch {
  roomId: string;
  fromSeq: number;
  throughSeq: number;
  events: MemorySource[];
}

interface Room {
  room_id: string;
  route: Route;
  inheritedArchiveParent?: string;
}

interface StoredSource {
  roomId: string;
  seq: number;
  kind: string;
  sourceId: string;
  authorName: string;
  content: string;
  createdAt: Date;
  metadata: Record<string, unknown>;
}

const sourceColumns = `e.room_id AS "roomId", e.seq, e.kind, e.source_id AS "sourceId",
  e.author_name AS "authorName", e.content, e.created_at AS "createdAt", e.metadata`;

function source(row: StoredSource, maxBytes: number, reason?: string): MemorySource {
  const bytes = Buffer.from(row.content);
  const truncated = bytes.length > maxBytes;
  const content = truncated ? bytes.subarray(0, maxBytes).toString("utf8").replace(/\uFFFD$/, "") : row.content;
  return {...row, content, createdAt: row.createdAt.toISOString(), reason,
    ...(truncated && {truncated, metadata: {...row.metadata, originalContentBytes: bytes.length}})};
}

const key = (row: {roomId: string; seq: number}) => JSON.stringify([row.roomId,row.seq]);

/** A room may see public threads that inherit its configured parent's audience.
 * Explicit groups are an operator assertion of shared audience for named rooms.
 * A confirmed private thread never exports messages, even with a stale mapping. */
export async function authorizedRooms(db: PoolClient, roomId: string, admitted: readonly string[],
  groups: MemoryGroups): Promise<Room[]> {
  const here = await db.query<Room>("SELECT room_id,route FROM clungus_rooms WHERE room_id=$1", [roomId]);
  const room = here.rows[0];
  if (!room) throw new Error("Unknown memory room");
  const {route} = room;
  const parent = route.parentId ?? route.channelId;
  if (!route.guildId || (!admitted.includes(parent) && !admitted.includes(route.channelId))) return [room];
  if (route.parentId) {
    const parentRoom = await db.query<{guild:string|null}>("SELECT route->>'guildId' AS guild FROM clungus_rooms WHERE room_id=$1",
      [`discord:${route.parentId}`]);
    if (parentRoom.rowCount && parentRoom.rows[0]!.guild !== route.guildId) return [room];
  }
  const publicAudience = route.parentId === null || route.visibility === "public";
  if (route.parentId && route.visibility === "public" && admitted.includes(route.parentId)) {
    room.inheritedArchiveParent = `discord:${route.parentId}`;
  }
  const mapped = Object.values(groups).filter(ids => ids.includes(route.channelId) ||
    (publicAudience && admitted.includes(parent) && ids.includes(parent))).flat();
  const others = await db.query<Room>(`SELECT room_id,route FROM clungus_rooms WHERE room_id <> $1
    AND route->>'guildId'=$2 AND (route->>'parentId'=ANY($3) OR route->>'channelId'=ANY($3))
    AND (
      (route->>'channelId'=$4 AND route->>'parentId' IS NULL AND $4=ANY($3)) OR
      ($5 AND $4=ANY($3) AND route->>'parentId'=$4 AND route->>'visibility'='public') OR
      ($6 AND (route->>'visibility') IS DISTINCT FROM 'private' AND
        (route->>'channelId'=ANY($7::text[]) OR
         (route->>'visibility'='public' AND route->>'parentId'=ANY($3) AND route->>'parentId'=ANY($7))))
    ) ORDER BY room_id`, [roomId, route.guildId, admitted, parent, publicAudience, route.visibility !== "private", mapped]);
  return [room, ...others.rows];
}

const stopWords = new Set(("a an and are as at be been but by can clungus could did do does don't for from " +
  "had has have hey how i if in into is it it's its just like me my of on or our so some that the their them " +
  "then there they this those to us was we were what when where which who why will with would you your").split(" "));

function terms(query: string): string[] {
  const words = query.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
  return [...new Set(words.filter(w => w.length > 1 && !stopWords.has(w)))].slice(0, 32);
}

interface Cutoff {roomId: string; seq: number; asOf?: Date}
interface Hit {room_id: string; seq: number}
interface RecallQuery {current: string; context: string}

function archiveGrants(rooms: Room[]) {
  const here = rooms[0]!;
  return here.inheritedArchiveParent ? [here.room_id,here.inheritedArchiveParent] : [here.room_id];
}

export function archivePage(db: PoolClient, rooms: Room[], target: string, before?: number) {
  return readLegacyPage(db,rooms[0]!.room_id,target,before,archiveGrants(rooms));
}

async function rankQuery(db: PoolClient, rooms: Room[], query: string, archiveRooms: string[], cutoff?: Cutoff): Promise<Hit[]> {
  const roomIds = rooms.map(r=>r.room_id);
  if (!query.trim()) return [];
  const words = terms(query);
  const scores = new Map<string,{hit:Hit; score:number}>();
  function vote(results: Hit[], weight: number) {
    results.forEach((hit,i) => {
      const id = JSON.stringify([hit.room_id,hit.seq]);
      const entry = scores.get(id) ?? {hit,score:0};
      entry.score += weight / (8 + i);
      scores.set(id,entry);
    });
  }
  if (words.length) {
    const lexical = await db.query<Hit>(`SELECT e.room_id,e.seq FROM clungus_events e,
      to_tsquery('simple',$2) q WHERE e.room_id=ANY($1::text[]) AND to_tsvector('simple',e.content) @@ q
      AND (e.room_id=$6 OR e.kind<>'job_result')
      AND (e.room_id IS DISTINCT FROM $3 OR e.seq < $4) AND ($5::timestamptz IS NULL OR e.created_at <= $5)
      ORDER BY ts_rank_cd(to_tsvector('simple',e.content),q,32) DESC,e.created_at DESC,e.room_id,e.seq LIMIT 24`,
      [roomIds, words.join(" | "), cutoff?.roomId, cutoff?.seq, cutoff?.asOf,roomIds[0]]);
    vote(lexical.rows,1);
    const dreams = await db.query<Hit>(`SELECT d.room_id,d.anchor_seq AS seq FROM clungus_dreams d
      WHERE d.room_id=ANY($1::text[]) AND d.kind='memory' AND d.retired_at IS NULL
      AND to_tsvector('simple',d.body) @@ to_tsquery('simple',$2)
      AND (d.room_id IS DISTINCT FROM $3 OR d.anchor_seq < $4) AND ($5::timestamptz IS NULL OR d.window_end <= $5)
      ORDER BY d.window_end DESC, d.room_id, d.anchor_seq LIMIT 12`, [roomIds, words.join(" | "), cutoff?.roomId, cutoff?.seq, cutoff?.asOf]);
    vote(dreams.rows,0.55);
  }
  if (archiveRooms.length) {
    const directOnly = archiveRooms.length===1 && archiveRooms[0]===`archive:${roomIds[0]}`;
    const originals = await selectLegacyEvidence(db,roomIds[0]!,query,12,archiveGrants(rooms),directOnly);
    vote(originals.filter(row=>!cutoff?.asOf || !row.createdAt || Date.parse(row.createdAt) <= cutoff.asOf.getTime())
      .map(row=>({room_id:row.roomId,seq:row.seq})),1);
  }
  vote(await semanticMatches(db,[...roomIds,...archiveRooms],query,18,cutoff),0.9);
  return [...scores.values()].sort((a,b) => b.score-a.score).map(entry => entry.hit);
}

async function hits(db: PoolClient, rooms: Room[], cues: RecallQuery, archives: boolean, cutoff?: Cutoff): Promise<Hit[]> {
  const archiveRooms = archives ? await authorizedLegacyRoomIds(db,rooms[0]!.room_id,archiveGrants(rooms)) : [`archive:${rooms[0]!.room_id}`];
  const focus = await rankQuery(db,rooms,cues.current,archiveRooms,cutoff);
  if (!cues.context.trim()) return focus;
  const discourse = await rankQuery(db,rooms,cues.context,archiveRooms,cutoff);
  // Room chatter can contain a recurring word hundreds of times. Ranking it on
  // a separate query preserves candidates that match the question being asked.
  const ordered = [...focus.slice(0,4),...discourse.slice(0,2),...focus.slice(4),...discourse.slice(2)];
  const unique = new Map<string,Hit>();
  for (const hit of ordered) {
    const id = JSON.stringify([hit.room_id,hit.seq]);
    if (!unique.has(id)) unique.set(id,hit);
  }
  return [...unique.values()];
}

async function hydrate(db: PoolClient, origin: string, anchors: Hit[], radius: number, cutoff?: Cutoff) {
  if (!anchors.length) return [];
  const result = await db.query<StoredSource>(`SELECT ${sourceColumns}
    FROM unnest($1::text[],$2::int[]) WITH ORDINALITY a(room_id,seq,rank)
    JOIN clungus_events e ON e.room_id=a.room_id AND e.seq BETWEEN a.seq::bigint-$3 AND a.seq::bigint+$3
    WHERE (e.room_id IS DISTINCT FROM $4 OR e.seq < $5) AND ($6::timestamptz IS NULL OR e.created_at <= $6)
      AND (e.room_id=$7 OR e.kind<>'job_result')
    ORDER BY a.rank,e.seq`, [anchors.map(a=>a.room_id),anchors.map(a=>a.seq),radius,cutoff?.roomId,cutoff?.seq,cutoff?.asOf,origin]);
  const seen = new Set<string>();
  return result.rows.filter(row => {
    const id = key(row);
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

async function neighborhoods(db: PoolClient, rooms: Room[], selected: Hit[], radius: number, maxBytes: number, cutoff?: Cutoff) {
  const live = selected.filter(hit=>!hit.room_id.startsWith("archive:"));
  const liveRows = await hydrate(db,rooms[0]!.room_id,live,radius,cutoff);
  const records = new Map<string,MemorySource>();
  for (const hit of selected) {
    const archive = hit.room_id.startsWith("archive:");
    const group = archive
      ? await readLegacyAround(db,rooms[0]!.room_id,hit.room_id,hit.seq,radius,archiveGrants(rooms))
      : liveRows.filter(row=>row.roomId===hit.room_id && Math.abs(row.seq-hit.seq)<=radius).map(row=>source(row,maxBytes));
    if (!group.some(row=>row.seq===hit.seq)) continue;
    for (const row of group) {
      if (cutoff?.asOf && row.createdAt && Date.parse(row.createdAt)>cutoff.asOf.getTime()) continue;
      const record = {...row,reason:radius ? "recalled exchange" : "search"};
      if (archive && Buffer.byteLength(record.content)>maxBytes) {
        record.content = Buffer.from(record.content).subarray(0,maxBytes).toString("utf8").replace(/\uFFFD$/,"");
        record.truncated = true;
      }
      if (!records.has(key(row))) records.set(key(row),record);
    }
  }
  // A small model may only have room for one or two sources. Keep the ranked
  // matches ahead of their neighbours, including when neighbourhoods overlap.
  const anchors = selected.flatMap(hit=>records.get(key({roomId:hit.room_id,seq:hit.seq})) ?? []);
  const anchorKeys = new Set(anchors.map(key));
  return [...anchors,...[...records.values()].filter(row=>!anchorKeys.has(key(row)))];
}

export async function search(db: PoolClient, rooms: Room[], query: string, group: boolean) {
  const found = await hits(db,rooms,{current:query,context:""},group);
  return neighborhoods(db,rooms,found.slice(0,16),0,512);
}

export async function around(db: PoolClient, rooms: Room[], target: string, seq: number, radius: number) {
  if (!Number.isSafeInteger(seq) || seq < 1 || seq > 2147483647) throw new Error("Invalid source sequence");
  if (!Number.isInteger(radius) || radius < 0 || radius > 8) throw new Error("Radius must be between 0 and 8");
  if (target.startsWith("archive:")) {
    const archived = await readLegacyAround(db,rooms[0]!.room_id,target,seq,radius,archiveGrants(rooms));
    const budget = Math.floor(12000 / Math.max(1,archived.length));
    return archived.map(row=>{
      const bytes = Buffer.from(row.content);
      return bytes.length <= budget ? row : {...row,truncated:true,
        content:bytes.subarray(0,budget).toString("utf8").replace(/\uFFFD$/,"")};
    });
  }
  if (!rooms.some(r=>r.room_id===target)) throw new Error("Source room is outside the memory scope");
  const rows = await hydrate(db,rooms[0]!.room_id,[{room_id:target,seq}],radius);
  if (!rows.some(row=>row.seq===seq)) return [];
  return rows.map(row=>source(row, Math.floor(12000 / rows.length), "read_around"));
}

async function references(db: PoolClient, rooms: Room[], replyIds: string[], query: string, through: number, asOf?: Date) {
  const here = rooms[0]!;
  const targets: DiscordReference[] = replyIds.map(messageId=>({messageId,channelId:here.route.channelId,reason:"reply target"}));
  for (const match of query.matchAll(/https?:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/channels\/(\d{15,22}|@me)\/(\d{15,22})\/(\d{15,22})(?!\d)/gi)) {
    if (targets.length >= 16) break;
    if (match[1] === (here.route.guildId ?? "@me"))
      targets.push({channelId:match[2]!,messageId:match[3]!,reason:"linked Discord message"});
  }
  if (here.route.parentId) targets.push({channelId:here.route.parentId,messageId:here.route.channelId,reason:"thread starter"});
  if (!targets.length) return [];
  const result = await db.query<StoredSource & {reason:string}>(`SELECT ${sourceColumns},
    t.reason FROM unnest($2::text[],$3::text[],$4::text[]) WITH ORDINALITY t(channel_id,message_id,reason,n)
    JOIN clungus_events e ON (t.reason='reply target' OR e.room_id='discord:'||t.channel_id)
      AND COALESCE(e.metadata->>'messageId',e.source_id)=t.message_id
    WHERE e.room_id=ANY($1::text[]) AND (e.room_id<>$5 OR e.seq<=$6) AND e.kind IN ('delivered','inbound')
      AND ($7::timestamptz IS NULL OR e.created_at <= $7)
    ORDER BY t.n`, [rooms.map(r=>r.room_id),targets.map(t=>t.channelId),targets.map(t=>t.messageId),
      targets.map(t=>t.reason),here.room_id,through,asOf]);
  const anchors = result.rows.map(row => source(row,4200,row.reason));
  const liveIds = new Set(result.rows.map(row=>String(row.metadata.messageId ?? row.sourceId)));
  const archived = await legacyReferences(db,archiveGrants(rooms),targets.filter(t=>!liveIds.has(t.messageId)),asOf);
  const labeled = new Set(anchors.map(key));
  const neighbors = await hydrate(db,here.room_id,anchors.map(row=>({room_id:row.roomId,seq:row.seq})),1,
    {roomId:here.room_id,seq:through+1,asOf});
  const exact = [...anchors,...archived].sort((a,b)=>Number(a.reason==="thread starter")-Number(b.reason==="thread starter"));
  return [...exact,...neighbors.filter(row=>!labeled.has(key(row))).map(row=>source(row,880,"adjacent to explicit reference"))];
}

async function liveState(db: PoolClient, rooms: Room[], throughSeq: number, relevant: number[], jobId?: string, asOf?: Date) {
  const here = rooms[0]!;
  const roomIds = rooms.map(r=>r.room_id);
  const jobs = await db.query(`SELECT room_id AS "roomId",job_id AS "jobId",status,
    CASE WHEN room_id=$2 OR thread_room_id=$2 THEN left(objective,240) END AS objective,
    CASE WHEN room_id=$2 OR thread_room_id=$2 THEN thread_room_id END AS "updatesIn",
    CASE WHEN room_id=$2 OR thread_room_id=$2 THEN left(detail,256) END AS detail,updated_at AS "updatedAt"
    FROM clungus_jobs WHERE room_id=ANY($1::text[]) OR thread_room_id=$2
    ORDER BY (room_id=$2 AND job_id IS NOT DISTINCT FROM $3) DESC,(status IN ('running','waiting')) DESC,
      (room_id=$2) DESC,updated_at DESC,job_id LIMIT 16`, [roomIds,here.room_id,jobId]);
  const threads = await db.query(`SELECT r.room_id AS "roomId", r.route->>'displayName' AS name,
    e.created_at AS "lastActive", e.author_name AS "lastAuthor", left(e.content,160) AS "lastMessage"
    FROM clungus_rooms r JOIN LATERAL (
      SELECT created_at,author_name,content FROM clungus_events WHERE room_id=r.room_id
        AND (r.room_id=$2 OR kind<>'job_result')
        AND (r.room_id<>$2 OR seq<=$3) AND ($4::timestamptz IS NULL OR created_at <= $4)
      ORDER BY seq DESC LIMIT 1
    ) e ON true
    WHERE r.room_id=ANY($1::text[]) AND r.route->>'parentId' IS NOT NULL
    ORDER BY e.created_at DESC,r.room_id LIMIT 10`, [roomIds,here.room_id,throughSeq,asOf]);
  const queued = await db.query(`SELECT id::text,state,left(text,160) AS text FROM clungus_outbox
    WHERE room_id=$1 AND kind='send' AND state <> 'done' ORDER BY id DESC LIMIT 4`, [here.room_id]);
  // The model's paraphrase can help rank a search. Show the speaker's original
  // words in the conversation, including for notes created before quotes were saved.
  const notes = await db.query(`SELECT d.anchor_seq AS "anchorSeq",d.citations,e.author_name AS speaker,
    coalesce(d.anchor_quote,left(e.content,300)) AS quote
    FROM clungus_dreams d JOIN clungus_events e ON e.room_id=d.room_id AND e.seq=d.anchor_seq
    WHERE d.room_id=$1 AND d.kind='memory' AND d.retired_at IS NULL AND d.anchor_seq <= $2 AND d.anchor_seq=ANY($4::int[])
    AND ($3::timestamptz IS NULL OR d.window_end <= $3)
    ORDER BY d.window_end DESC,d.anchor_seq DESC LIMIT 3`, [here.room_id,throughSeq,asOf,relevant]);
  return JSON.stringify({route:here.route,jobId,jobs:jobs.rows,threads:threads.rows,
    observationsWithSourceSequences:notes.rows,unconfirmedReplies:queued.rows});
}

export async function assembleMemory(db: PoolClient, rooms: Room[], throughSeq: number, query: string,
  replyIds: string[], asOf?: Date, jobId?: string): Promise<RoomMemory> {
  const roomId = rooms[0]!.room_id;
  const tail = await db.query<StoredSource>(`SELECT ${sourceColumns} FROM clungus_events e WHERE e.room_id=$1
    AND e.seq <= $2 ORDER BY e.seq DESC LIMIT 256`, [roomId,throughSeq]);
  const recent: MemorySource[] = [];
  let size = 0;
  for (const row of tail.rows) {
    const item = source(row,16_000);
    size += Buffer.byteLength(JSON.stringify(item));
    if (size > 96_000 && recent.length) break;
    recent.push(item);
  }
  recent.reverse();
  const summaries = await db.query<{fromSeq:number;throughSeq:number;text:string}>(`SELECT from_seq AS "fromSeq",through_seq AS "throughSeq",summary AS text
    FROM clungus_compactions WHERE room_id=$1 AND through_seq <= $2 ORDER BY through_seq DESC LIMIT 64`, [roomId,throughSeq]);
  // Retrieve from outside the newest verbatim window; the packer may select a shorter tail.
  const cutoff = {roomId,seq:Math.max(1,throughSeq-automaticRecentRows),asOf};
  const refs = await references(db,rooms,replyIds,query,throughSeq,asOf);
  const active = await db.query<{objective:string}>(`SELECT left(objective,180) AS objective FROM clungus_jobs
    WHERE room_id=$1 AND status IN ('running','waiting') ORDER BY updated_at DESC LIMIT 2`, [roomId]);
  // A short callback such as "classic" inherits its subject from the conversation.
  const discourse = [rooms[0]!.route.displayName, ...refs.slice(0,2).map(r=>r.content.slice(0,160)),
    ...tail.rows.slice(0,3).map(r=>r.content.slice(0,180)), ...active.rows.map(r=>r.objective)].filter(Boolean).join("\n");
  // A job receipt alone needs the current job and room history. Generic text in
  // its serialized payload used to pull unrelated archive jokes into status reports.
  const ranked = query.trim() ? await hits(db,rooms,{current:query.slice(0,1500),context:discourse},true,cutoff) : [];
  const matches = ranked.slice(0,6);
  const evidence = await neighborhoods(db,rooms,matches,1,1800,cutoff);
  const relevant = [...matches.filter(hit=>hit.room_id===roomId).map(hit=>hit.seq),
    ...refs.filter(row=>row.roomId===roomId).map(row=>row.seq)];
  let summaryBytes = 0;
  const boundedSummaries = summaries.rows.filter(row => {
    summaryBytes += Buffer.byteLength(row.text);
    return summaryBytes <= 80_000;
  }).reverse();
  return {
    roomId, firstSeq: throughSeq > 0 ? 1 : null, throughSeq, recent,
    summaries: boundedSummaries,
    references: refs, evidence,
    state: await liveState(db,rooms,throughSeq,relevant,jobId,asOf),
  };
}

export async function nextBatch(db: PoolClient, skipRooms: readonly string[]): Promise<CompactionBatch|null> {
  const room = await db.query<{room_id:string; first:number; last:number}>(`SELECT r.room_id,
    COALESCE(c.covered,0)+1 AS first, r.cursor-32 AS last FROM clungus_rooms r
    LEFT JOIN LATERAL (SELECT max(through_seq) AS covered FROM clungus_compactions WHERE room_id=r.room_id) c ON true
    WHERE r.cursor-32 > COALESCE(c.covered,0) AND NOT (r.room_id=ANY($1::text[]))
    ORDER BY r.cursor-COALESCE(c.covered,0) DESC,r.room_id LIMIT 1`, [skipRooms]);
  const next = room.rows[0];
  if (!next) return null;
  const rows = await db.query<StoredSource>(`SELECT ${sourceColumns} FROM clungus_events e
    WHERE room_id=$1 AND seq BETWEEN $2 AND $3 ORDER BY seq LIMIT 32`, [next.room_id,next.first,next.last]);
  let bytes = 0;
  const events: MemorySource[] = [];
  for (const row of rows.rows) {
    if (row.seq !== next.first+events.length) throw new Error("Missing event in compaction range");
    const item = source(row,12_000);
    bytes += Buffer.byteLength(JSON.stringify(item));
    if (bytes > 24_000 && events.length) break;
    events.push(item);
  }
  return events.length ? {roomId:next.room_id,fromSeq:next.first,throughSeq:events.at(-1)!.seq,events} : null;
}
