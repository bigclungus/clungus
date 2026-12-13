// Use a dedicated, disposable Temporal server. Workers poll the real Clungus queues.
// Supply CLUNGUS_SMOKE_DATABASE_URL and CLUNGUS_SMOKE_TEMPORAL_ADDRESS after building.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client, Connection } from "@temporalio/client";
import { bundleWorkflowCode, DefaultLogger, NativeConnection, Runtime, Worker } from "@temporalio/worker";
import { Pool } from "pg";
import { assertAllowed, initControl } from "../dist/packages/operator/src/control.js";
import { createInferenceScheduler } from "../dist/packages/harness/src/inference.js";
import { activitiesFor } from "../dist/packages/runtime/src/activities.js";
import { dispatchOne } from "../dist/packages/runtime/src/dispatch.js";
import { Store } from "../dist/packages/storage/src/index.js";

const address = process.env.CLUNGUS_SMOKE_TEMPORAL_ADDRESS;
const databaseUrl = process.env.CLUNGUS_SMOKE_DATABASE_URL;
if (!address || !databaseUrl) {
  throw new Error("Set CLUNGUS_SMOKE_TEMPORAL_ADDRESS and CLUNGUS_SMOKE_DATABASE_URL to disposable services.");
}
const suffix = randomUUID().replaceAll("-", "");
const schema = `smoke_${suffix}`;
const url = new URL(databaseUrl);
url.searchParams.set("options", `-csearch_path=${schema}`);
const admin = new Pool({ connectionString: databaseUrl });
const pool = new Pool({ connectionString: url.href });
const store = new Store(url.href);
const parent = { guildId: "smoke-guild", channelId: `parent-${suffix}`, parentId: null };
const thread = { ...parent, channelId: `thread-${suffix}`, parentId: parent.channelId };
const request = "Run the red and blue reports.";
const guidance = "Use violet for the blue report.";
const banter = "the pigeon union is meeting again";
const deliveries = [];
const working = new Set();
const gate = Promise.withResolvers();
const workers = [];
const runs = [];
let connection;
let native;
let client;
let workerFailure;
let nextMessage = 0;

function modelResult(text, calls = []) {
  return {
    text, calls,
    assistant: {
      role: "assistant", api: "openai-completions", provider: "smoke", model: "scripted",
      timestamp: 0, stopReason: calls.length ? "toolUse" : "stop",
      content: calls.length
        ? calls.map(({ name, args, id }) => ({ type: "toolCall", name, arguments: args, id }))
        : [{ type: "text", text }],
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    },
  };
}

// The script selects known model actions. Model quality and Discord's live API are outside this smoke.
async function modelStep({ messages, tools, roomLayout }) {
  if (tools.some(tool => tool.name === "shell")) {
    const objective = messages.find(m => ["red report", "blue report"].includes(m.content))?.content;
    assert.ok(objective, "worker receives objective");
    const history = messages.find(m => m.role === "tool" && m.name === "read_history");
    if (!history) return modelResult("", [{ name: "read_history", id: "history", args: {} }]);
    assert.ok(history.content.includes(request), "worker can read the original Discord request");
    working.add(objective);
    await gate.promise;
    const revised = messages.some(m => m.role === "user" && m.content.includes("Explicit job guidance")
      && m.content.includes(guidance));
    return modelResult(revised ? "finished violet" : `finished ${objective}`);
  }
  const last = messages.at(-1);
  if (last.role === "tool") {
    assert.ok(!last.isError, last.content);
    if (last.name === "start_job" && !last.content.startsWith("Existing job")) {
      return modelResult("", [{name:"start_job",id:"red-again",args:{sourceSeq:1,deliverable:1,objective:"red report, reworded"}}]);
    }
    return modelResult(last.name === "start_job" ? "both jobs started" : "steering processed");
  }
  const events = last.content.split("\n").filter(line=>line.startsWith("{")).map(line => JSON.parse(line));
  if (events.some(event => event.content === request)) {
    return modelResult("", ["red report", "blue report"].map((objective, i) =>
      ({ name: "start_job", args: { objective,sourceSeq:events[0].seq,deliverable:i+1 }, id: `start-${i}` })));
  }
  if (events.some(event => event.content === guidance)) {
    const state = JSON.parse(messages[roomLayout.stateIndex].content);
    const jobId = state.jobs.find(job => job.objective === "blue report")?.jobId;
    assert.ok(jobId, "the room model can resolve the job by its objective");
    return modelResult("", [{ name: "steer_job", args: { text: guidance, jobId }, id: "steer" }]);
  }
  const results = events.filter(event => event.kind === "job_result").map(event => JSON.parse(event.content).detail);
  if (results.length) return modelResult(results.join("\n"));
  return modelResult(`heard: ${events.map(event => event.content).join(" ")}`);
}

async function message(route, content, id = String(++nextMessage)) {
  await store.ingest({ id, route, content, authorId: "operator", authorName: "Operator",
    createdAt: new Date().toISOString() });
}

function heard(route, text) {
  return deliveries.some(d => d.route.channelId === route.channelId && d.text.includes(text));
}

function runWorker(worker) {
  workers.push(worker);
  runs.push(worker.run().catch(error => { workerFailure = error; }));
}

async function until(description, ready) {
  const deadline = Date.now() + 45_000;
  const send = async (route, text, id) => {
    deliveries.push({ route, text, id });
    return `fake-discord-${id}`;
  };
  while (!ready()) {
    if (workerFailure) throw workerFailure;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${description}. Sent: ${JSON.stringify(deliveries)}`);
    const check = roomId => assertAllowed(pool, roomId);
    for (const kind of ["wake", "send"]) await dispatchOne(store, client, send, check, kind);
    await sleep(25);
  }
}

try {
  await admin.query(`CREATE SCHEMA ${schema}`);
  await store.init();
  await initControl(pool);
  Runtime.install({ logger: new DefaultLogger("WARN") });
  connection = await Connection.connect({ address });
  native = await NativeConnection.connect({ address });
  client = new Client({ connection });
  const workflowBundle = await bundleWorkflowCode({
    workflowsPath: fileURLToPath(new URL("../dist/packages/runtime/src/workflows.js", import.meta.url)),
    logger: new DefaultLogger("WARN"),
  });
  const scheduler = createInferenceScheduler();
  let chatOptions;
  for (const [taskQueue, kind] of [["clungus-chat", "chat"], ["clungus-jobs", "job"]]) {
    const activities = { ...activitiesFor(kind, store, pool, scheduler, []), modelStep };
    const options = { connection: native, taskQueue, workflowBundle, activities };
    if (kind === "chat") chatOptions = options;
    runWorker(await Worker.create(options));
  }
  await message(thread, request, "initial");
  await message(thread, request, "initial"); // Discord reconnect redelivery
  await until("both jobs executing", () => working.size === 2 && heard(thread, "both jobs started"));
  workers[0].shutdown();
  await runs[0];
  await message(thread, banter);
  await message(parent, "hello from main");
  runWorker(await Worker.create(chatOptions));
  await until("chat in both rooms while jobs are held", () =>
    heard(thread, banter) && heard(parent, "hello from main"));
  await message(thread, guidance); // Plain message with no reply or mention
  await until("the room forwards the change", () => heard(thread, "steering processed"));
  gate.resolve();
  await until("two job outcomes in the originating thread", () =>
    heard(thread, "finished violet") && heard(thread, "finished red report"));
  assert.equal(deliveries.filter(d => d.route.channelId === parent.channelId).length, 1);
  assert.equal(deliveries.filter(d => d.text === "both jobs started").length, 1);
  for (const d of deliveries.filter(d => d.route.channelId === thread.channelId)) assert.deepEqual(d.route, thread);
  const { rows } = await pool.query("SELECT objective, status, detail FROM clungus_jobs ORDER BY objective");
  assert.deepEqual(rows, [
    { objective: "blue report", status: "completed", detail: "finished violet" },
    { objective: "red report", status: "completed", detail: "finished red report" },
  ]);
  const roomId = "discord:" + thread.channelId;
  const seed = {roomId,objective:"retry fixture"};
  await store.jobState({...seed,jobId:"original",status:"failed",detail:"ModelOutputError: truncated"});
  await store.jobState({...seed,jobId:"attempt",retryOf:"original",status:"running",detail:""});
  await store.jobState({...seed,jobId:"attempt",retryOf:"original",status:"running",detail:"File verified",milestone:true});
  await store.jobState({...seed,jobId:"attempt",retryOf:"original",status:"running",detail:"Second result",milestone:true});
  await store.jobState({...seed,jobId:"attempt",status:"running",detail:""});
  assert.equal((await store.lookupJob(roomId,"original",true)).detail,"Second result");
  assert.equal((await store.lookupJob(roomId,"original")).status,"failed");
  assert.equal((await pool.query("SELECT 1 FROM clungus_events WHERE room_id=$1 AND metadata->>'jobMilestone'='true'",[roomId])).rowCount,1);
  console.log("Passed: duplicate delivery, concurrent jobs, chat-worker restart, live chat in parent and thread, job history access, plain-message steering, thread-bound completion.");
} finally {
  gate.resolve();
  if (client) {
    for (const route of [thread, parent]) {
      await client.workflow.getHandle(`room:discord:${route.channelId}`).terminate("Smoke finished").catch(() => {});
    }
  }
  for (const worker of workers) if (worker.getState() === "RUNNING") worker.shutdown();
  await Promise.allSettled(runs);
  await native?.close();
  await connection?.close();
  await store.close();
  await pool.end();
  try {
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  } finally {
    await admin.end();
  }
}
