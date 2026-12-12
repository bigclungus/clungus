// Build first, then set CLUNGUS_SMOKE_DATABASE_URL to disposable PostgreSQL.
// Discord snowflakes, events, attachments and routes in this check are synthetic.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { initControl } from "../dist/packages/operator/src/control.js";
import { Store } from "../dist/packages/storage/src/index.js";
import { recoverHistory } from "../dist/packages/discord/src/history.js";

const connectionString = process.env.CLUNGUS_SMOKE_DATABASE_URL;
assert.ok(connectionString, "Supply CLUNGUS_SMOKE_DATABASE_URL.");
const schema = `catchup_${randomUUID().replaceAll("-", "")}`;
const url = new URL(connectionString);
url.searchParams.set("options", `-csearch_path=${schema}`);
const pool = new Pool({ connectionString: url.href });
const epoch = 1420070400000n;
const baseMs = Date.parse("2026-12-12T03:00:00Z");
const iso = second => new Date(baseMs + second * 1000).toISOString();
const snowflake = second => String((BigInt(baseMs + second * 1000) - epoch) << 22n);
const parent = { guildId: snowflake(1), channelId: snowflake(2), parentId: null, visibility: "public" };
const thread = offset => ({ ...parent, channelId: snowflake(offset), parentId: parent.channelId });
const a = thread(3);
const b = thread(4);
const sparse = thread(5);
const room = route => `discord:${route.channelId}`;
const make = (route, second, content, metadata = {}) => ({
  id: snowflake(second), route, authorId: snowflake(6), authorName: "Fixture",
  content, createdAt: iso(second), ...metadata,
});
const first = make(a, 10, "An already captured earlier message.");
const missing = make(a, 20, "The first missed part is the map.", {
  attachments: [{ name: "map.png", url: "https://example.invalid/map.png" }],
});
const reply = make(a, 22, "The second part refers to the map.", { replyToId: missing.id });
const caret = make(a, 30, "^");
const storeForRun = () => new Store(url.href, [parent.channelId]);
let store = storeForRun();
const start = (route, second) => store.discordRecoveryStart(route.channelId, parent.channelId, iso(second));
const recover = (route, through, events) => store.ingestDiscordRecovery(route.channelId, through, events);
const wakes = async route => Number((await pool.query(
  "SELECT count(*) FROM clungus_outbox WHERE kind='wake' AND room_id=$1", [room(route)])).rows[0].count);
const archive = async route => (await pool.query(
  `SELECT source_id,author_name,content,metadata,created_at,seq FROM clungus_events
   WHERE room_id=$1 AND kind='inbound' ORDER BY seq`, [room(route)])).rows;

try {
  await pool.query(`CREATE SCHEMA ${schema}`);
  await initControl(pool);
  await store.init();
  // Before first enrollment on an upgraded instance, the child may already
  // contain a newer caret. Its own oldest ID would jump over the entire gap.
  const oldParent = { ...parent, channelId: snowflake(90) };
  const oldChild = { ...thread(91), parentId: oldParent.channelId };
  const prior = make(oldParent, 5, "parent existed before the upgrade");
  const lone = make(oldChild, 20, "^");
  await store.ingest(prior);
  await store.ingest(lone);
  const enrollment = await store.discordRecoveryStart(oldChild.channelId, oldParent.channelId, iso(30));
  assert.equal(enrollment, String(BigInt(prior.id) - 1n));
  const missed = [make(oldChild, 10, "offline source"), make(oldChild, 15, "offline reply")];
  await recover(oldChild, lone.id, [...missed, lone]);
  assert.deepEqual((await archive(oldChild)).map(e => e.content), ["^", "offline source", "offline reply"]);
  const quiet = { ...thread(92), parentId: oldParent.channelId };
  await store.discordRecoveryStart(quiet.channelId, oldParent.channelId, iso(30));
  await store.ingest(make(quiet, 27, "live turn awaiting completion"));
  const turn = await store.loadRoom(room(quiet));
  await store.ingestDiscordRecovery(quiet.channelId, snowflake(25), [make(quiet, 25, "quiet archived row")], true);
  await store.finishTurn({roomId: room(quiet), cursor: turn.events[0].seq, text: ""});
  assert.equal((await store.loadRoom(room(quiet))).cursor, 2,
    "committing the live turn incorporates the following quiet rows into the room cursor");
  assert.equal((await pool.query("SELECT 1 FROM clungus_outbox WHERE room_id=$1 AND kind='send'", [room(quiet)])).rowCount, 0,
    "finishing silently must not queue a send");
  const question = make(quiet, 31, "question for Clungus", { addressedToClungus: true });
  await store.ingest(question);
  const nextTurn = await store.loadRoom(room(quiet));
  assert.equal(nextTurn.isGuild, true);
  assert.equal(nextTurn.events[0].metadata.addressedToClungus, true);
  await store.finishTurn({ roomId: room(quiet), cursor: nextTurn.events[0].seq, text: "fixture reply" });
  const sent = await store.claim("send");
  assert.equal(sent.roomId, room(quiet));
  const discordReplyId = snowflake(32);
  await store.ack(sent, discordReplyId);
  await store.ingest(make(quiet, 33, "follow-up without a ping", { replyToId: discordReplyId }));
  assert.equal((await store.loadRoom(room(quiet))).events[0].repliesToClungus, true);
  const floor = await start(parent, 0);
  assert.equal(floor, String(BigInt(snowflake(0)) - 1n));
  // Sparse pre-upgrade history and a newer already-consumed caret.
  await store.ingest(first);
  await store.ingest(caret);
  const existing = await archive(a);
  await store.finishTurn({ roomId: room(a), cursor: existing.at(-1).seq, text: "" });
  const from = await start(a, 35);
  assert.ok(BigInt(from) < BigInt(missing.id), "cold start must scan behind the newest live event");
  const before = await wakes(a);
  await recover(a, caret.id, [caret, reply, missing, first]);
  const recovered = await archive(a);
  assert.deepEqual(recovered.slice(0, 2), existing, "do not rewrite the original immutable sequence");
  assert.deepEqual(recovered.slice(2).map(e => e.source_id), [missing.id, reply.id]);
  assert.deepEqual(recovered[2].metadata.attachments, missing.attachments);
  assert.equal(recovered[2].author_name, missing.authorName);
  assert.equal(recovered[3].metadata.authorId, reply.authorId);
  assert.equal(recovered[3].metadata.replyToId, missing.id);
  for (const [i, source] of [missing, reply].entries()) assert.equal(recovered[2 + i].created_at.toISOString(), source.createdAt);
  assert.ok((await wakes(a)) > before, "new historical inputs must wake the room");
  const pending = await store.loadRoom(room(a));
  assert.deepEqual(pending.events.map(e => e.content), [missing.content, reply.content]);

  const after = await wakes(a);
  await recover(a, caret.id, [first, missing, reply, caret]);
  await recover(a, first.id, [first]); // A slower concurrent scanner completes an older page.
  assert.equal(await wakes(a), after);
  assert.equal(await start(a, 50), caret.id, "stale pages must not move the checkpoint backwards");
  const emptyThrough = snowflake(40);
  await recover(a, emptyThrough, []); // E.g. bot-only messages between human events.
  assert.equal(await wakes(a), after);
  await store.close();
  store = storeForRun();
  await store.init();
  assert.equal(await start(a, 60), emptyThrough);
  assert.equal((await archive(a)).length, 4);
  assert.equal(await start(b, 60), floor, "one thread cannot advance its sibling");
  await store.ingest(make(sparse, 32, "^"));
  assert.ok(BigInt(await start(sparse, 60)) < BigInt(missing.id),
    "a child first observed after an outage must retain the earlier watched parent floor");
  const pair = [make(sparse, 23, "reference"), make(sparse, 24, "question")];
  await recover(sparse, snowflake(32), pair);
  const olderTurn = await store.loadRoom(room(sparse));
  assert.deepEqual(olderTurn.events.map(e => e.content), ["^"]);
  await store.finishTurn({roomId: room(sparse), cursor: olderTurn.events[0].seq, text: ""});
  assert.deepEqual((await store.loadRoom(room(sparse))).events.map(e => e.content), ["reference", "question"]);

  const wrong = make(b, 43, "Other room");
  await assert.rejects(recover(a, wrong.id, [wrong]));
  assert.equal((await archive(b)).length, 0);
  const part1 = make(a, 41, "Would otherwise have been inserted first.");
  const part2 = make(a, 42, "injected page failure");
  await pool.query("ALTER TABLE clungus_events ADD CHECK (content <> 'injected page failure')");
  await assert.rejects(recover(a, part2.id, [part1, part2]));
  assert.equal(await start(a, 65), emptyThrough);
  assert.equal(await wakes(a), after);
  assert.equal((await archive(a)).length, 4);
  const corrected = { ...part2, content: "retried page succeeds" };
  await recover(a, corrected.id, [part1, corrected]);
  assert.equal(await start(a, 65), corrected.id);
  const live = make(a, 44, "simultaneous live and history paths");
  const raceBefore = await wakes(a);
  await Promise.all([store.ingest(live), recover(a, live.id, [live]), recover(a, live.id, [live])]);
  assert.equal((await archive(a)).filter(e => e.source_id === live.id).length, 1);
  assert.equal(await wakes(a), raceBefore + 1);

  const backlog = thread(7);
  await start(backlog, 70);
  const history = Array.from({length: 4}, (_, i) => make(backlog, 50 + i, `historical ${i}`));
  await store.ingestDiscordRecovery(backlog.channelId, history.at(-1).id, history, true);
  assert.equal(await wakes(backlog), 0, "an intermediate archive page is context only");
  assert.equal((await store.loadRoom(room(backlog))).events.length, 0);
  await store.close();
  store = storeForRun();
  await store.init();
  assert.equal(await start(backlog, 80), history.at(-1).id);
  const tail = Array.from({length: 12}, (_, i) => make(backlog, 60 + i, `recent ${i}`));
  await recover(backlog, tail.at(-1).id, tail);
  const historyRead = await store.readHistory(room(backlog));
  for (const source of [...history, ...tail]) assert.ok(historyRead.includes(source.content));
  const actionable = await store.loadRoom(room(backlog));
  assert.deepEqual(actionable.events.map(e => e.content), tail.slice(-8).map(e => e.content));
  await store.finishTurn({ roomId: room(backlog), cursor: actionable.events.at(-1).seq, text: "" });
  assert.equal((await store.loadRoom(room(backlog))).events.length, 0);
  const tailWakes = await wakes(backlog);
  await recover(backlog, tail.at(-1).id, tail);
  assert.equal(await wakes(backlog), tailWakes);

  // Drive the adapter's real page walker over a descending REST fixture. The
  // last page contains only bot messages, and the first process misses page 2.
  const paged = thread(8);
  const items = Array.from({length: 216}, (_, i) => {
    const message = make(paged, 100 + i, `message-${i}`);
    return i < 20 || i === 215 ? { id: message.id, message } : { id: message.id };
  });
  const fetchPage = async id => items.filter(i => BigInt(i.id) > BigInt(id)).slice(0, 100).reverse();
  const bounded = items.at(-2).id; // An event received after the ceiling belongs to the next scan.
  const commit = (id, page, contextOnly) => store.ingestDiscordRecovery(paged.channelId, id, page, contextOnly);
  let reads = 0;
  await assert.rejects(recoverHistory(await start(paged, 320), bounded, async id => {
    if (++reads === 2) throw new Error("injected disconnect");
    return fetchPage(id);
  }, commit, new AbortController().signal), /injected disconnect/);
  const resumed = await start(paged, 330);
  assert.ok(BigInt(resumed) >= BigInt(items[11].id) && BigInt(resumed) < BigInt(items[12].id));
  assert.equal(await wakes(paged), 0);
  await recoverHistory(resumed, bounded, fetchPage, commit, new AbortController().signal);
  assert.equal(await start(paged, 340), bounded);
  assert.equal((await archive(paged)).length, 20);
  assert.deepEqual((await store.loadRoom(room(paged))).events.map(e => e.sourceId), items.slice(12, 20).map(i => i.id));
  console.log("Passed gap recovery, duplicate wake suppression, metadata, independent resume, page rollback, live/history race and restart across bot-only REST pages.");
} finally {
  await store.close();
  try { await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); } finally { await pool.end(); }
}
