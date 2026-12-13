// Run "seed" on a disposable PostgreSQL and disk-backed Temporal server. Stop both servers,
// restart them with the same volumes, then run "resume" in a fresh Node process.
// Set CLUNGUS_SMOKE_DATABASE_URL, CLUNGUS_SMOKE_TEMPORAL_ADDRESS, CLUNGUS_RECONNECT_DIR
// (a new directory for these two phases). The model and Discord transport are fixtures.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client, Connection } from "@temporalio/client";
import { Worker, NativeConnection, Runtime, DefaultLogger, bundleWorkflowCode } from "@temporalio/worker";
import { Pool } from "pg";
import { createInferenceScheduler } from "../dist/packages/harness/src/inference.js";
import { assertAllowed, initControl } from "../dist/packages/operator/src/control.js";
import { activitiesFor } from "../dist/packages/runtime/src/activities.js";
import { dispatchOne } from "../dist/packages/runtime/src/dispatch.js";
import { Store } from "../dist/packages/storage/src/index.js";

const phase = process.argv[2];
assert.ok(["seed", "resume"].includes(phase), "Use seed or resume.");
const address = process.env.CLUNGUS_SMOKE_TEMPORAL_ADDRESS;
const databaseUrl = process.env.CLUNGUS_SMOKE_DATABASE_URL;
const dir = process.env.CLUNGUS_RECONNECT_DIR;
assert.ok(address && databaseUrl && dir, "Set the three CLUNGUS smoke environment variables.");
if (phase === "seed") await mkdir(dir); // Never reuse another run's workspace.
const checkpointPath = join(dir, "checkpoint.json");
const checkpoint = phase === "resume" ? JSON.parse(await readFile(checkpointPath, "utf8")) : null;
const nonce = checkpoint?.nonce ?? randomUUID().replaceAll("-", "");
assert.match(nonce, /^[a-f0-9]{32}$/);
const schema = `reconnect_${nonce}`;
const scoped = new URL(databaseUrl);
scoped.searchParams.set("options", `-csearch_path=${schema}`);
const pool = new Pool({ connectionString: scoped.href });
const store = new Store(scoped.href);
const route = { channelId: nonce, guildId: "smoke-guild", parentId: "smoke-parent" };
const roomId = `discord:${route.channelId}`;
const request = "run a two-step job";
const waiting = "queued with the worker offline";
const shellFile = join(dir, "effects.txt");
const effects = async () => (await readFile(shellFile, "utf8")).trim().split(/\r?\n/);
Object.assign(process.env, { CLUNGUS_ENABLE_SHELL: "true", CLUNGUS_WORKSPACE: dir, CLUNGUS_STATE_DIR: dir });
let native, connection, client, failure, heldId, resumedId;
const workers = [];
const runs = [];
const jobs = () => pool.query("SELECT job_id, status, detail FROM clungus_jobs WHERE room_id=$1", [roomId]);
const pgStarted = async () => (await pool.query("SELECT pg_postmaster_start_time()::text AS t")).rows[0].t;
const ingest = (id, content) => store.ingest({ route, id, content, authorId: "smoke", authorName: "Smoke",
  createdAt: new Date().toISOString() });

function result(text, name, args) {
  const calls = name ? [{ id: name, name, args }] : [];
  return { text, calls, assistant: { role: "assistant", api: "openai-completions", provider: "fixture", model: "fixture",
    content: name ? [{ type: "toolCall", id: name, name, arguments: args }] : [{ type: "text", text }],
    stopReason: name ? "toolUse" : "stop", timestamp: 0 } };
}

async function modelStep({ tools, messages, purpose }) {
  if (purpose === "background_requests") {
    const pending = JSON.parse(messages.at(-1).content).pending;
    return result("", "assign_work", {assignments:pending.map(row=>({seq:row[0],executor:row[2]===request ? "worker" : "chat"}))});
  }
  if (tools.some(tool => tool.name === "shell")) {
    const completed = messages.filter(m => m.role === "tool" && m.name === "shell");
    for (const m of completed) assert.equal(JSON.parse(m.content).status, "completed");
    if (!completed.length) return result("", "shell", { command: "echo first >> effects.txt" });
    if (completed.length === 2) return result("two steps finished");
    if (phase === "seed") {
      await pool.query("INSERT INTO clungus_control(scope,state) VALUES ($1,'paused') ON CONFLICT DO NOTHING", [`room:${roomId}`]);
    }
    return result("", "shell", { command: "echo second >> effects.txt" });
  }
  const last = messages.at(-1);
  if (last.role === "tool") return result("started");
  const events = last.content.split("\n").filter(line=>line.startsWith("{")).map(line => JSON.parse(line));
  const source = events.find(e=>e.content === request);
  if (source) return result("", "start_job", { sourceSeq:source.seq, objective: "run two shell steps" });
  return result(events.map(e => e.kind === "job_result" ? JSON.parse(e.content).detail : e.content).join("\n"));
}

async function poll(ready) {
  const deadline = Date.now() + 75_000;
  while (!(await ready())) {
    if (failure) throw failure;
    if (Date.now() >= deadline) throw new Error(`${phase} timed out`);
    for (const kind of ["wake", "send"]) {
      await dispatchOne(store, client, async (target, _text, id) => {
        assert.deepEqual(target, route);
        return `fixture-${id}`;
      }, id => assertAllowed(pool, id), kind);
    }
    await sleep(50);
  }
}

async function stopWorkers() {
  for (const worker of workers) if (worker.getState() === "RUNNING") worker.shutdown();
  await Promise.all(runs);
}

try {
  if (phase === "seed") await pool.query(`CREATE SCHEMA ${schema}`);
  await initControl(pool);
  await store.init();
  Runtime.install({ logger: new DefaultLogger("ERROR") });
  connection = await Connection.connect({ address });
  native = await NativeConnection.connect({ address });
  client = new Client({ connection });
  const room = client.workflow.getHandle(`room:${roomId}`);
  if (checkpoint) {
    assert.notEqual(await pgStarted(), checkpoint.pgStarted, "PostgreSQL server must restart between phases");
    assert.notEqual(process.pid, checkpoint.workerPid, "Replacement worker must run in a fresh process");
    assert.equal((await room.describe()).runId, checkpoint.roomRunId);
    const prior = await client.workflow.getHandle(`job:${checkpoint.jobId}`).describe();
    assert.equal(prior.runId, checkpoint.jobRunId);
    assert.equal(prior.status.name, "RUNNING");
    assert.deepEqual(await effects(), ["first"]);
    assert.ok((await store.loadRoom(roomId)).events.some(e => e.content === waiting));
    assert.deepEqual((await jobs()).rows.map(r => r.status), ["running"]);
    await pool.query("DELETE FROM clungus_control WHERE scope=$1 AND state='paused'", [`room:${roomId}`]);
  }
  const workflowBundle = await bundleWorkflowCode({
    workflowsPath: fileURLToPath(new URL("../dist/packages/runtime/src/workflows.js", import.meta.url)),
    logger: new DefaultLogger("ERROR"),
  });
  for (const [kind, taskQueue] of [["chat", "clungus-chat"], ["job", "clungus-jobs"]]) {
    const actual = activitiesFor(kind, store, pool, createInferenceScheduler(), [route.channelId]);
    const activities = { ...actual, modelStep, async toolStep(input) {
      try {
        const output = await actual.toolStep(input);
        if (phase === "resume" && input.name === "shell") resumedId = input.operationId;
        return output;
      } catch (e) {
        if (e.type === "ControlPaused") heldId = input.operationId;
        throw e;
      }
    } };
    const worker = await Worker.create({ connection: native, taskQueue, workflowBundle, activities });
    workers.push(worker);
    runs.push(worker.run().catch(error => { failure = error; }));
  }
  if (!checkpoint) {
    await ingest("1", request);
    await poll(() => Boolean(heldId));
    const [job] = (await jobs()).rows;
    assert.equal(job.status, "running");
    const jobHandle = client.workflow.getHandle(`job:${job.job_id}`);
    await poll(async () => (await jobHandle.fetchHistory()).events.some(e => e.timerStartedEventAttributes));
    await stopWorkers();
    await ingest("2", waiting);
    assert.deepEqual(await effects(), ["first"]);
    const saved = { nonce, pgStarted: await pgStarted(), workerPid: process.pid, heldId, jobId: job.job_id,
      roomRunId: (await room.describe()).runId, jobRunId: (await jobHandle.describe()).runId };
    await writeFile(checkpointPath, JSON.stringify(saved), { flag: "wx" });
    console.log("Job held between shell steps, pending room message committed.", saved);
  } else {
    await ingest("1", request); // Duplicate gateway event after reconnect.
    await poll(async () => {
      const { rows } = await pool.query("SELECT text FROM clungus_outbox WHERE kind='send' AND state='done'");
      return [waiting, "two steps finished"].every(s => rows.some(r => r.text.includes(s)));
    });
    assert.deepEqual((await jobs()).rows, [{ job_id: checkpoint.jobId, status: "completed", detail: "two steps finished" }]);
    assert.equal((await client.workflow.getHandle(`job:${checkpoint.jobId}`).describe()).runId, checkpoint.jobRunId);
    assert.equal(checkpoint.heldId, resumedId);
    assert.deepEqual(await effects(), ["first", "second"]);
    const { rows } = await pool.query("SELECT text FROM clungus_outbox WHERE kind='send' AND state='done'");
    for (const expected of ["started", waiting, "two steps finished"]) {
      assert.equal(rows.filter(row => row.text.includes(expected)).length, 1);
    }
    console.log("Recovered same room and job runs, pending message and single delivery per reply.", {
      workerPid: process.pid, pgStarted: await pgStarted(), jobRunId: checkpoint.jobRunId, roomRunId: checkpoint.roomRunId,
      shellLines: await effects(), resumedOperation: resumedId, delivered: rows.map(r => r.text),
    });
    await room.terminate("Recovery smoke completed");
  }
} finally {
  await stopWorkers();
  await native?.close();
  await connection?.close();
  await store.close();
  await pool.end();
}
