// Build first. Run against disposable PostgreSQL and Temporal services selected by
// CLUNGUS_SMOKE_DATABASE_URL / CLUNGUS_SMOKE_TEMPORAL_ADDRESS. Inference is captured locally.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Connection, Client } from "@temporalio/client";
import { NativeConnection, Worker, Runtime, DefaultLogger, bundleWorkflowCode } from "@temporalio/worker";
import { Pool } from "pg";
import { Store } from "../dist/packages/storage/src/index.js";
import { activitiesFor } from "../dist/packages/runtime/src/activities.js";
import { readPersona, editPersona } from "../dist/packages/runtime/src/persona.js";
import { createInferenceScheduler } from "../dist/packages/harness/src/inference.js";
import { initControl } from "../dist/packages/operator/src/control.js";
import { dreamActivities } from "../dist/packages/dreaming/src/activities.js";
import { dreamSchema } from "../dist/packages/dreaming/src/schema.js";
import { createCompactionActivities } from "../dist/packages/runtime/src/compaction.js";

const databaseUrl = process.env.CLUNGUS_SMOKE_DATABASE_URL;
const address = process.env.CLUNGUS_SMOKE_TEMPORAL_ADDRESS;
assert.ok(databaseUrl && address, "Supply isolated PostgreSQL and Temporal smoke addresses");
const nonce = randomUUID().replaceAll("-", "");
const schema = `memory_${nonce}`;
const url = new URL(databaseUrl);
url.searchParams.set("options", `-csearch_path=${schema}`);
const pool = new Pool({ connectionString: url.href });
const guildId = "100000000000000001";
const route = (n, parentId = null, visibility = "public") =>
  ({ channelId: String(100000000000000000n + BigInt(n)), guildId, parentId, visibility });
const parent = route(2);
const origin = route(3, parent.channelId);
const sibling = route(4, parent.channelId);
const privateThread = route(5, parent.channelId, "private");
const foreignParent = route(6);
const dm = { ...route(7), guildId: null, visibility: "private" };
const unknown = { ...route(8, parent.channelId) };
delete unknown.visibility;
const otherGuild = { ...route(9, parent.channelId), guildId: "200000000000000001" };
const explicit = route(10);
const store = new Store(url.href, [parent.channelId, explicit.channelId, foreignParent.channelId],
  { friends: [origin.channelId, explicit.channelId] });
const room = r => `discord:${r.channelId}`;
const folder = await mkdtemp(join(tmpdir(), "clungus-memory-probe-"));
process.env.CLUNGUS_PERSONA_FILE = join(folder, "voice.md");
process.env.CLUNGUS_ENABLE_SHELL = "false";
process.env.CLUNGUS_EMBEDDING_DIR = join(folder, "missing-weights");
process.env.CLUNGUS_INFERENCE_CONFIG = join(folder, "inference.json");
let gatewayId = 150000000000000000n;
const forbidden = ["PRIVATETRACE", "GUILDTRACE", "DMTRACE", "UNKNOWNTRACE", "OUTSIDETRACE"];
const allowed = "OPAL_LID";
const oldTarget = "VINTAGE_HANDLE";
const live = "Which cobalt kettle was it? I'm replying to the older note.";
const voice = "House style: short sentences and the occasional bad pun.";
const captured = [];
const dreamAnchor = "Please circle back to the park permit on Monday";
const followup = "Did we settle on a day for the park permit?";
const dreamWindow = route(11, parent.channelId);
let deferDream = true;
const server = createServer(async (req, res) => {
  let body = "";
  for await (const data of req) body += data;
  if (req.url !== "/v1/chat/completions") {
    res.writeHead(404).end();
    return;
  }
  const request = JSON.parse(body);
  const system = request.messages.find(m => m.role === "system")?.content || "";
  let answer = "Fixture response.";
  if (system.includes("Write archival notes")) {
    const first = JSON.parse(request.messages.at(-1).content.split("\n")[0]);
    answer = JSON.stringify([{ text: "The conversation opened with a note about the handle.", sources: [first.seq] }]);
  } else if (system.includes("Review this room")) {
    if (deferDream) {
      deferDream = false;
      res.writeHead(429,{"content-type":"application/json","retry-after":"1"}).end(JSON.stringify({error:{message:"at capacity"}}));
      return;
    }
    answer = JSON.stringify([{ kind: "follow_up", anchor: 1, citations: [1], quote: dreamAnchor, body: followup }]);
  } else captured.push(request);
  const chunks = [{ content: answer }, {}].map((delta, index) =>
    "data: " + JSON.stringify({ id: "fixture", model: "fixture-qwen", object: "chat.completion.chunk",
      choices: [{ index: 0, delta, finish_reason: index ? "stop" : null }] }) + "\n\n");
  res.writeHead(200, { "content-type": "text/event-stream" }).end(chunks.join("") + "data: [DONE]\n\n");
});
let native, connection, worker, run, handle, compactor;
async function ingest(route, content, extra = {}) {
  const id = String(++gatewayId);
  await store.ingest({ id, route, content, authorId: "1234", authorName: "Pal", createdAt: new Date().toISOString(), ...extra });
  return id;
}
async function until(check) {
  const deadline = Date.now() + 25_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for the fixture");
    await sleep(40);
  }
}
async function drain(roomId) {
  const pending = await store.loadRoom(roomId);
  if (pending.events.length) {
    await store.finishTurn({ roomId, cursor: pending.events.at(-1).seq, text: "" });
    await drain(roomId);
  }
}
function noLeaks(text) {
  for (const marker of forbidden) assert.ok(!text.includes(marker), `private or unshared source leaked: ${marker}`);
}

// Drive the real workflow and storage activities with captured model decisions.
// The verification target must come from the receipt the workflow gave the model.
let recall;
function recallDecision({ messages, tools }) {
  const call = (name, args) => ({ text: "", calls: [{ id: name, name, args }],
    assistant: { role: "assistant", content: [{ type: "toolCall", id: name, name, arguments: args }] } });
  if (tools.some(t => t.name === "mark_addressee")) return call("mark_addressee", { invitationSeq: 1 });
  const names = tools.map(t => t.name);
  const last = messages.filter(m => m.role === "tool").at(-1);
  if (!last) return call("search_history", { query: recall.query, scope: "group" });
  if (last.name === "search_history") {
    recall.afterSearch = names;
    const hits = JSON.parse(last.content);
    const hit = hits.find(h => h.seq === recall.source.seq && h.roomId === recall.source.roomId);
    if (hit) {
      recall.hit = hit;
      assert.ok(!hits.some(h => h.seq === recall.otherSeq && h.roomId === hit.roomId));
      return call("read_around", { roomId: hit.roomId, seq: recall.reject ? recall.otherSeq : hit.seq, radius: 1 });
    }
  }
  recall.afterVerification = names;
  recall.receipt = last;
  return { text: recall.done, calls: [], assistant: { role: "assistant", content: [{ type: "text", text: recall.done }] } };
}

async function importArchive() {
  const archive = join(folder, "test.jsonl");
  const original = "cobalt kettle ARCHIVE_MARKER\u2028雪";
  const record = JSON.stringify([1, "100000000000001000", parent.channelId, "Pal", "2020-03-10T00:00:00Z", original]);
  const manifest = { format: "clungus-discord-archive-v1", source: "ubuntu/discord-history.db:messages", rows: 1 };
  const hash = createHash("sha256").update(record + "\n").digest("hex");
  await writeFile(archive, [JSON.stringify(manifest), record, JSON.stringify({ rows: 1, sha256: hash })].join("\n") + "\n");
  const cli = fileURLToPath(new URL("../dist/packages/operator/src/legacy-archive.js", import.meta.url));
  for (let i = 0; i < 2; i++) await promisify(execFile)(process.execPath, [cli, "import", archive], {
    env: { ...process.env, DATABASE_URL: url.href }, timeout: 12_000,
  });
  const count = async name => Number((await pool.query(`SELECT count(*) FROM ${name}`)).rows[0].count);
  assert.equal(await count("clungus_legacy_messages"), 1);
  assert.equal((await pool.query("SELECT content FROM clungus_legacy_messages")).rows[0].content, original);
  assert.equal(await count("clungus_events"), 0);
  assert.equal(await count("clungus_outbox"), 0);
}

try {
  await pool.query(`CREATE SCHEMA ${schema}`);
  await initControl(pool);
  await store.init();
  await pool.query(dreamSchema);
  await importArchive();
  const original = await readPersona();
  const edit = { operationId: "one", expectedRevision: original.revision, text: voice };
  const applied = await editPersona(edit);
  assert.equal(applied.status, "applied");
  assert.deepEqual(await editPersona(edit), applied);
  assert.equal((await editPersona({ ...edit, operationId: "two", text: "stale" })).status, "conflict");
  assert.equal((await readPersona()).text, voice);
  await assert.rejects(editPersona({ ...edit, text: "reuse the same id with different content" }));
  await assert.rejects(editPersona({ ...edit, operationId: "huge", expectedRevision: applied.revision, text: "雪".repeat(401) }));

  for (const [source, marker] of [[privateThread, forbidden[0]], [otherGuild, forbidden[1]], [dm, forbidden[2]],
    [unknown, forbidden[3]], [foreignParent, forbidden[4]], [parent, "PUBLIC_PARENT"], [sibling, allowed], [explicit, "GROUPROOM"]]) {
    await ingest(source, `cobalt kettle ${marker}`);
    await drain(room(source));
  }
  await ingest(sibling, "That afternoon we played cards.");
  await drain(room(sibling)); // The evidence marker is absent from the live list of thread previews.
  const targetId = await ingest(origin, `original note: ${oldTarget}`);
  for (let i = 1; i < 65; i++) await ingest(origin, `daily chatter number ${i}. ` + "popcorn ".repeat(180));
  await drain(room(origin));
  const finalId = await ingest(origin, live, { replyToId: targetId });
  const results = await store.searchHistory(room(origin), "kettle", "group");
  noLeaks(results);
  for (const marker of [allowed, "PUBLIC_PARENT", "GROUPROOM"]) assert.ok(results.includes(marker), marker);
  assert.ok((await store.readAround(room(origin), 1, 0, room(sibling))).includes(allowed));
  await assert.rejects(store.readAround(room(origin), 1, 0, room(privateThread)));
  const roomState = await store.loadRoom(room(origin));
  assert.ok(JSON.stringify(roomState.memory.references).includes(oldTarget));
  assert.ok(roomState.memory.evidence.some(source => source.roomId === room(sibling) && source.content.includes(allowed)),
    `Current question did not retrieve sibling. Selected: ${roomState.memory.evidence.map(row => row.content.slice(0, 45)).join(" | ")}`);
  noLeaks(JSON.stringify(roomState));
  const jobMemory = await store.loadJobMemory(room(origin), "fixture");
  noLeaks(JSON.stringify(jobMemory));

  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const setWindow = (contextWindow, maxTokens) => writeFile(process.env.CLUNGUS_INFERENCE_CONFIG, JSON.stringify({
    endpoints: { fixture: { provider: "openai-compatible", baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
      model: "fixture-qwen", contextWindow, maxTokens, slots: 1 } }, pools: { chat: ["fixture"], job: ["fixture"] },
  }));
  await setWindow(32768, 4096);
  Runtime.install({ logger: new DefaultLogger("ERROR") });
  connection = await Connection.connect({ address });
  native = await NativeConnection.connect({ address });
  const client = new Client({ connection });
  const workflowBundle = await bundleWorkflowCode({ workflowsPath: fileURLToPath(
    new URL("../dist/packages/runtime/src/workflows.js", import.meta.url)), logger: new DefaultLogger("ERROR") });
  const queue = `memory-smoke-${nonce}`;
  const scheduler = createInferenceScheduler();
  const reviewer = dreamActivities(pool, [parent.channelId], scheduler);
  const activities = { ...activitiesFor("chat", store, pool, scheduler, []), ...createCompactionActivities(store, scheduler), ...reviewer };
  const infer = activities.modelStep;
  activities.modelStep = input => recall ? recallDecision(input) : infer(input);
  worker = await Worker.create({ connection: native, taskQueue: queue, workflowBundle, activities });
  run = worker.run();
  compactor = await client.workflow.start("CompactConversations", { workflowId: `compact-${nonce}`, taskQueue: queue, workflowExecutionTimeout: "45 seconds" });
  await until(async () => (await pool.query("SELECT 1 FROM clungus_compactions WHERE room_id=$1", [room(origin)])).rowCount);
  await compactor.cancel();
  await compactor.result().catch(() => {});
  assert.ok((await store.readAround(room(origin), 1, 0)).includes(oldTarget), "raw event survives summary");
  handle = await client.workflow.start("ConversationWorkflow", {
    workflowId: `memory-smoke:${nonce}`, taskQueue: queue, args: [{ roomId: room(origin) }],
  });
  await until(() => captured.length);
  const wire = JSON.stringify(captured[0].messages);
  noLeaks(wire);
  assert.ok(!wire.includes("ARCHIVE_MARKER"), "ungranted legacy text leaked");
  for (const value of [voice, live, oldTarget, allowed]) assert.ok(wire.includes(value), `missing in actual chat request: ${value}`);
  assert.equal(captured[0].model, "fixture-qwen");
  assert.ok(!("max_tokens" in captured[0]));
  await until(async () => (await pool.query("SELECT count(*)::int AS count FROM clungus_outbox WHERE kind='send'")).rows[0].count > 0);
  assert.equal(captured.length, 1, "automatic recall should fit in the first model request");
  // Replaying the captured request at intake is idempotent.
  await store.ingest({ id: finalId, route: origin, content: live, authorId: "1234", authorName: "Pal", createdAt: new Date().toISOString() });
  assert.equal((await store.loadRoom(room(origin))).events.length, 0);
  await setWindow(8192, 2048);
  const smallerRequest = "Checking again: which cobalt kettle?";
  await ingest(origin, smallerRequest, { replyToId: targetId });
  await handle.signal("wake");
  await until(() => captured.length === 2);
  const reduced = JSON.stringify(captured[1].messages);
  assert.ok(reduced.length < wire.length / 2, "smaller backend must repack actual outbound request");
  noLeaks(reduced);
  for (const value of [smallerRequest, voice, allowed, oldTarget, "conversation opened"]) {
    assert.ok(reduced.includes(value), `lost priority material in smaller window: ${value}`);
  }
  assert.ok(!("max_tokens" in captured[1]));
  console.log(`Outbound chat lengths (serialized characters): 32k window ${wire.length}, 8k ${reduced.length}.`);
  await setWindow(32768, 4096);
  // Model-authored edits can be attempted with perfectly valid CAS inputs from a
  // room that must never export its contents into the global voice document.
  for (const source of [privateThread, dm, unknown]) {
    await activities.toolStep({ roomId: room(source), name: "edit_persona", operationId: `edit/${source.channelId}`,
      args: { expectedRevision: applied.revision, text: forbidden[0] } });
    assert.deepEqual(await readPersona(), { text: voice, revision: applied.revision });
  }
  for (const source of [parent, origin]) assert.equal(await store.isSharedPersonaSource(room(source)), true);
  const invalidEdit = await activities.toolStep({roomId: room(parent), name: "edit_persona", operationId: "too-long",
    args: {expectedRevision: applied.revision, text: "snow".repeat(2049)}});
  assert.match(invalidEdit, /8192 UTF-8 bytes/);
  // Review twice with the same logical window, then with a distinct overlapping window.
  // Actual dream reviewer/model transport, transaction and outbox run in all three.
  await ingest(dreamWindow, dreamAnchor);
  await drain(room(dreamWindow));
  const window = { roomId: room(dreamWindow), end: new Date(Date.now() + 50).toISOString() };
  for (const [i, end] of [window.end, window.end, new Date(Date.now() + 500).toISOString()].entries()) {
    const reviewHandle = await client.workflow.start("DreamRoomWorkflow", {
      workflowId: `dream-smoke-${nonce}-${i}`, taskQueue: queue, workflowExecutionTimeout: "45 seconds", args: [{ ...window, end }],
    });
    await reviewHandle.result();
    if (i===0) assert.ok((await reviewHandle.fetchHistory()).events.some(e=>e.timerStartedEventAttributes),
      "A busy endpoint parks the current dream page in Temporal and resumes the same review.");
  }
  const records = await pool.query("SELECT text FROM clungus_outbox WHERE kind='send' AND room_id=$1", [window.roomId]);
  assert.deepEqual(records.rows, [{ text: followup }]);
  const invalid = {kind: "follow_up", citations: [1], anchor: 1, quote: "missing evidence", body: "unsupported follow-up"};
  await reviewer.dreamCommit({roomId: room(privateThread), end: window.end}, 1, [invalid], applied.revision);
  const leaked = await pool.query("SELECT 1 FROM clungus_outbox WHERE text=$1", [invalid.body]);
  assert.equal(leaked.rowCount, 0);
  const unrelated = await pool.query("SELECT count(*)::int AS count FROM clungus_dreams WHERE room_id <> $1", [window.roomId]);
  assert.equal(unrelated.rows[0].count, 0);
  const progressRoom = route(12, parent.channelId);
  const anchorId = await ingest(progressRoom,dreamAnchor);
  await drain(room(progressRoom));
  await store.jobState({roomId:room(parent),threadRoomId:room(progressRoom),jobId:"permit",objective:dreamAnchor,status:"running",detail:"Review in progress."});
  const pending = {kind:"research",anchor:1,citations:[1],quote:dreamAnchor,body:"Research the permit."};
  const memoryFinding = {...pending,kind:"memory",body:"A model's speculative paraphrase."};
  const threadReview = await reviewer.dreamCommit({roomId:room(progressRoom),end:new Date().toISOString()},1,[pending,memoryFinding],applied.revision);
  assert.equal(threadReview.job,undefined,"the linked parent job already covers this progress thread");
  // The fresh verbatim row is already in history. Pin the verified quote when
  // it becomes an explicit reference instead of injecting every dream on all turns.
  await ingest(progressRoom,"This permit?",{replyToId:anchorId});
  const notes = JSON.parse((await store.loadJobMemory(room(progressRoom),"permit")).state).observationsWithSourceSequences;
  assert.deepEqual(notes,[{anchorSeq:1,citations:[1],speaker:"Pal",quote:dreamAnchor}]);
  const source = {roomId: `archive:${parent.channelId}`, seq: 1, channel: parent.channelId};
  const query = "ARCHIVE_MARKER";
  const otherSeq = 2;
  await pool.query(`INSERT INTO clungus_legacy_messages
    (seq,message_id,channel_id,author_name,content,source_ts,created_at,provenance)
    VALUES ($1,'100000000000001001',$2,'The Second Clungus','Put it on the shelf.','2020-03-10T00:00:01Z',
      '2020-03-10T00:00:01Z','fixture')`, [otherSeq,source.channel]);
  await pool.query("INSERT INTO clungus_legacy_grants(room_id,channel_id,reason) VALUES($1,$2,'recall smoke test')",
    [room(parent),source.channel]);
  const expected = JSON.parse(await store.readAround(room(origin),source.seq,1,source.roomId)).events;
  assert.ok(expected.some(e => e.seq === otherSeq));
  for (const reject of [false,true]) {
    recall = {source, query, otherSeq, reject, done: `Verified recall trial ${reject}.`};
    await ingest(origin,"Clungus, can you check what we were replying to in the old archive?",{addressedToClungus:true});
    await handle.signal("wake");
    await until(async () => (await pool.query("SELECT 1 FROM clungus_outbox WHERE room_id=$1 AND text=$2", [room(origin),recall.done])).rowCount);
    assert.ok(recall.hit, "search must return the real anchor");
    assert.ok(recall.afterSearch.includes("read_around"));
    assert.ok(!recall.afterSearch.includes("search_history") && !recall.afterSearch.includes("read_history"));
    assert.ok(!recall.afterVerification.includes("read_around"));
    assert.equal(recall.receipt.name,"read_around");
    if (reject) {
      assert.equal(recall.receipt.isError,true);
      assert.match(recall.receipt.content,/Only a returned search hit/);
    } else {
      assert.deepEqual(JSON.parse(recall.receipt.content).events,expected);
    }
  }
  recall = undefined;
  console.log("Verified source-linked archive lookup, adjacent messages, and rejection of an authorized but unreturned target.");
  console.log("Passed archive isolation, persona CAS/retry, scoped group reads, first inference grounding, compaction, and dream retry/window deduplication.");
} finally {
  await compactor?.terminate("Smoke completed").catch(() => {});
  await handle?.terminate("Smoke completed").catch(() => {});
  if (worker?.getState() === "RUNNING") worker.shutdown();
  await run;
  await native?.close();
  await connection?.close();
  if (server.listening) await new Promise(resolve => server.close(resolve));
  await store.close();
  try { await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); } finally { await pool.end(); }
  await rm(folder, { recursive: true, force: true });
}
