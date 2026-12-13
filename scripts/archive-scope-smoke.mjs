// Exercise migration and model-visible source permissions against disposable PostgreSQL.
// Set CLUNGUS_SMOKE_DATABASE_URL and run after building in a clone with the prior release commit.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { Pool } from "pg";
import ts from "typescript";
import { Store } from "../dist/packages/storage/src/index.js";
import { backfillDiscordHistory } from "../dist/packages/operator/src/discord-history.js";

const address = process.env.CLUNGUS_SMOKE_DATABASE_URL;
assert.ok(address, "Supply CLUNGUS_SMOKE_DATABASE_URL.");
const namespace = `archive_${randomUUID().replaceAll("-", "")}`;
const url = new URL(address);
url.searchParams.set("options", `-csearch_path=${namespace}`);
const db = new Pool({ connectionString: url.href });
const base = "2020-02-01T10:00:";
const sourceDate = delta => `${base}${String(delta).padStart(2, "0")}.000Z`;
const sid = delta => String((BigInt(Date.parse(sourceDate(delta))) - 1420070400000n) << 22n);
const guildId = "980000000000000001";
const main = {channelId: "980000000000000002", guildId, parentId: null, visibility: "public"};
const testing = {...main, channelId: "980000000000000003"};
const thread = {...main, channelId: "980000000000000004", parentId: main.channelId};
const outside = {...main, channelId: "980000000000000005"};
const hidden = {...thread, channelId: "980000000000000006", visibility: "private"};
const room = route => `discord:${route.channelId}`;
const store = new Store(url.href, [main.channelId, testing.channelId, outside.channelId]);
const originalRef = `archive:${main.channelId}`;
const extraRef = `archive:discord:${main.channelId}`;
const original = "brassbell historic message from the original archive";
const extra = "brassbell new Discord-only supplement marker";
const laterOriginal = "brassbell a second original message";
const provenance = "ubuntu/discord-history.db:messages";
const repo = fileURLToPath(new URL("../", import.meta.url));
await mkdir(join(repo, ".clungus"), {recursive: true});
const build = await mkdtemp(join(repo, ".clungus", "archive-reader-"));
let previous;

// Run the previous reader's real init AND retrieval path, before and after migration.
// Compile the seven TypeScript sources from the last release with the old archive layout.
async function previousStore() {
  const ref = "4be88528adb5327e93a875a2dc6344a5ec38c712";
  const git = async args => (await promisify(execFile)("git", args, {cwd: repo})).stdout;
  const files = await git(["ls-tree", "-r", "--name-only", ref, "packages/storage/src", "packages/dreaming/src/schema.ts"]);
  for (const file of files.trim().split(/\r?\n/)) {
    const source = await git(["show", `${ref}:${file}`]);
    const js = ts.transpileModule(source, {compilerOptions: {module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023}});
    const dest = join(build, file.replace(/\.ts$/, ".js"));
    await mkdir(dirname(dest), {recursive: true});
    await writeFile(dest, js.outputText);
  }
  const {Store: PreviousStore} = await import(pathToFileURL(join(build, "packages/storage/src/index.js")).href);
  return new PreviousStore(url.href, [main.channelId, testing.channelId, outside.channelId]);
}

try {
  await db.query(`CREATE SCHEMA ${namespace}`);
  previous = await previousStore();
  await previous.init();
  for (const [seq, delta, content] of [[1, 10, original], [2, 30, laterOriginal]]) {
    await db.query("INSERT INTO clungus_legacy_messages VALUES ($1,$2,$3,'The Second Clungus',$4,$5::text,$5::text::timestamptz,$6)",
      [seq, sid(delta), main.channelId, content, sourceDate(delta), provenance]);
  }
  for (const route of [main, testing]) await db.query(
    "INSERT INTO clungus_legacy_grants(room_id,channel_id,reason) VALUES($1,$2,'prior shared archive')", [room(route), main.channelId]);
  await store.init();
  await store.init(); // Every gateway/worker boot runs the schema migration.
  const projected = await db.query("SELECT seq,sender_name,historical_self,content FROM clungus_legacy_attributed ORDER BY seq");
  assert.deepEqual(projected.rows, [original, laterOriginal].map((content, i) =>
    ({seq: i + 1, sender_name: "Clungus", historical_self: true, content})));
  let id = 990000000000000000n;
  for (const route of [main, testing, thread, outside, hidden]) await store.ingest({
    id: String(++id), createdAt: new Date().toISOString(), authorName: "Fixture", authorId: "1001",
    route, content: `which brassbell history can I see? https://discord.com/channels/${guildId}/${main.channelId}/${sid(10)} https://discord.com/channels/${guildId}/${main.channelId}/${sid(20)}`,
  });

  await store.discordRecoveryStart(main.channelId, main.channelId, new Date().toISOString());
  const messages = [[10, original], [20, extra], [30, laterOriginal]].map(([delta, content]) => ({
    id: sid(delta), content, channel_id: main.channelId, timestamp: sourceDate(delta),
    author: {id: "980000000000001001", username: "fixture"}, mentions: [], mention_roles: [],
    type: 0, attachments: [], embeds: [],
  }));
  const read = async before => messages.filter(m => BigInt(m.id) < BigInt(before)).reverse();
  const outboxState = async () => (await db.query("SELECT id,room_id,kind,state FROM clungus_outbox ORDER BY id")).rows;
  const initialOutbox = await outboxState();
  const conn = await db.connect();
  try {
    const run = apply => backfillDiscordHistory(conn, main.channelId, "980000000000001002", read, guildId, apply);
    assert.equal((await run(false)).missing, 1);
    assert.equal((await run(true)).inserted, 1);
    assert.equal((await run(true)).inserted, 0);
  } finally { conn.release(); }
  assert.deepEqual(await outboxState(), initialOutbox, "historical-only import must leave the live mailbox untouched");
  const scopedSeq = (await db.query("SELECT seq FROM clungus_discord_history WHERE message_id=$1", [sid(20)])).rows[0].seq;
  await previous.init(); // Simulate restoring the previous release against the upgraded database.
  for (const table of ["clungus_legacy_messages", "clungus_legacy_attributed"]) {
    const legacy = await db.query(`SELECT content FROM ${table} ORDER BY seq`);
    assert.deepEqual(legacy.rows.map(r => r.content), [original, laterOriginal]);
  }
  for (const route of [testing, main]) {
    const oldSearch = await previous.searchHistory(room(route), "brassbell", "group");
    assert.ok(oldSearch.includes(original));
    assert.ok(!oldSearch.includes(extra), "prior release leaked supplement to legacy raw grant");
  }
  for (const [route, seesOriginal, seesExtra] of [
    [main, true, true], [thread, true, true], [testing, true, false], [outside, false, false], [hidden, false, false],
  ]) {
    const reader = room(route);
    const results = JSON.parse(await store.searchHistory(reader, "brassbell", "group"));
    const sources = results.filter(row => row.roomId.startsWith("archive:"));
    assert.equal(sources.some(row => row.roomId === originalRef && row.excerpt === original), seesOriginal, reader);
    assert.equal(sources.some(row => row.roomId === extraRef && row.excerpt === extra), seesExtra, reader);
    const exact = JSON.parse(await store.searchHistory(reader, "brassbell", "room"));
    assert.equal(exact.some(row => row.excerpt === extra), route === main, `room-only search ${reader}`);
    assert.equal(exact.some(row => row.roomId === originalRef), false);
    for (const [view, read] of [
      ["around", (ref, seq) => store.readAround(reader, seq, 8, ref)],
      ["page", ref => store.readHistory(reader, undefined, 0, ref)],
    ]) {
      const old = JSON.parse(await read(originalRef, 1)).events;
      assert.equal(old.some(row => row.content === original), seesOriginal, `original ${reader}`);
      const mixedNeighbors = view === "around" && seesOriginal && seesExtra;
      assert.equal(old.some(row => row.content === extra && row.roomId === extraRef), mixedNeighbors, `original neighbors ${reader}`);
      const added = JSON.parse(await read(extraRef, scopedSeq)).events;
      assert.equal(added.some(row => row.content === extra), seesExtra, `supplement ${reader}`);
      assert.equal(added.some(row => row.content === original && row.roomId === originalRef), mixedNeighbors, `supplement neighbors ${reader}`);
      if (mixedNeighbors) assert.deepEqual(added.map(r => r.content), [original, extra, laterOriginal]);
    }
    const memory = (await store.loadRoom(reader)).memory;
    assert.equal(memory.evidence.some(row => row.content === extra), seesExtra, `automatic recall ${reader}`);
    assert.equal(memory.references.some(row=>row.content===original && row.reason==="linked Discord message"),seesOriginal,`linked original ${reader}`);
    assert.equal(memory.references.some(row=>row.content===extra && row.reason==="linked Discord message"),seesExtra,`linked supplement ${reader}`);
  }
  console.log("Passed populated legacy migration, namespace-scoped search, paging, neighbor reads and automatic recall.");
} finally {
  await previous?.close();
  await store.close();
  try { await db.query(`DROP SCHEMA IF EXISTS ${namespace} CASCADE`); } finally { await db.end(); }
  await rm(build, {recursive: true, force: true});
}
