// Build first, then point CLUNGUS_SMOKE_TEMPORAL_ADDRESS at a disposable Temporal.
// Unique workflow IDs and a private queue. Model, database and Discord are fixtures.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client, Connection } from "@temporalio/client";
import { ApplicationFailure } from "@temporalio/common";
import { bundleWorkflowCode, Worker, NativeConnection, Runtime, DefaultLogger } from "@temporalio/worker";

const address = process.env.CLUNGUS_SMOKE_TEMPORAL_ADDRESS;
if (!address) throw new Error("Set CLUNGUS_SMOKE_TEMPORAL_ADDRESS to a disposable server.");
Runtime.install({logger: new DefaultLogger("ERROR")});
const queue = "capacity-smoke-" + randomUUID();
const connection = await Connection.connect({ address });
const native = await NativeConnection.connect({ address });
const client = new Client({ connection });
const bundle = await bundleWorkflowCode({ workflowsPath: fileURLToPath(new URL("../dist/packages/workflows/src/workflows.js", import.meta.url)) });
const rooms = {};
for (const name of ["busy", "available", "quota", "daily-reset"]) rooms[name] = { events: [], writes: [], cursor: 0 };
const toolOps = [], observed = [], jobStates = [];
let beforeTools = 0, afterTools = 0, jobRefusals = 0;
const capacity = () => ApplicationFailure.nonRetryable("HTTP 429", "InferenceCapacity", {retryAfterMs: 10});
const memory = roomId => ({ roomId, firstSeq:null, throughSeq:0, recent:[], summaries:[], evidence:[], state: roomId });
const message = (room, content) => rooms[room].events.push({ seq: rooms[room].events.length + 1, authorName: "O", content });
function call(name, args) {
  return { text:"", calls:[{id:name, name, args}], assistant:{role:"assistant", content:[{type:"toolCall",id:name,name,arguments:args}]} };
}
const activities = {
  async loadRoom(id) {
    const room = rooms[id];
    return { cursor: room.cursor, events: room.events.filter(e => e.seq > room.cursor), context:"", memory:memory(id) };
  },
  async finishTurn({roomId,cursor,text}) {
    rooms[roomId].writes.push({cursor,text});
    rooms[roomId].cursor = cursor;
  },
  async toolStep(op) { toolOps.push([op.roomId,op.name,op.operationId]); return "recorded"; },
  async jobState(input) { jobStates.push(input); },
  async loadJobMemory(roomId) { return memory(roomId); },
  async modelStep({messages,tools,roomLayout}) {
    const room = messages[roomLayout.stateIndex].content;
    const result = text => ({text,calls:[]});
    if (tools.some(t => t.name === "shell")) {
      if (!messages.some(m => m.role === "tool" && m.name === "shell")) return call("shell",{command:"fixture"});
      if (++jobRefusals === 1) throw capacity();
      if (jobRefusals === 2) throw ApplicationFailure.nonRetryable("Model output was truncated","ModelOutputError");
      if (jobRefusals === 3) {
        assert.ok(messages.some(m=>m.role==="user" && m.content.includes("one smaller edit")));
        return call("record_progress",{verified:"Report verified",next:"Finish in blue"});
      }
      assert.ok(messages.some(m=>m.role==="user" && m.content.includes("Latest checkpoint: Report verified")));
      assert.ok(messages.some(m => m.role === "user" && m.content.includes("use blue")));
      return result("blue");
    }
    if (room === "available") return result("ready");
    if (room === "quota") throw ApplicationFailure.nonRetryable("credit exhausted", "InferenceQuota");
    if (room === "daily-reset") throw ApplicationFailure.nonRetryable("HTTP 429", "InferenceCapacity", {retryAfterMs:86_400_000});
    if (!messages.some(m => m.role === "tool" && m.name === "edit_persona")) {
      const pending = messages[roomLayout.pinnedEnd-1].content.split("\n").map(line => JSON.parse(line).content);
      observed.push(pending);
      if (++beforeTools === 1) throw capacity();
      return call("edit_persona",{expectedRevision:"test",text:"test"});
    }
    if (++afterTools <= 3) throw capacity();
    return result("one answer");
  },
};
async function waitFor(predicate, label) {
  const deadline = Date.now()+75_000;
  while (!await predicate()) {
    if (Date.now()>deadline) throw Error("Timeout waiting for " + label);
    await sleep(40);
  }
}
const handles = [];
let worker, run;
async function startWorker() {
  worker = await Worker.create({connection:native, taskQueue:queue, workflowBundle:bundle, activities});
  run = worker.run();
}
async function stopWorker() { if (worker) { worker.shutdown(); await run; worker=undefined; } }
async function room(name) {
  const handle = await client.workflow.start("ConversationWorkflow",{workflowId:queue+"/"+name,taskQueue:queue,args:[{roomId:name}]});
  handles.push(handle);
  return handle;
}
const hasTimer = async h => (await h.fetchHistory()).events.some(e => e.timerStartedEventAttributes);
try {
  await startWorker();
  message("busy","first"); const busy = await room("busy");
  await waitFor(() => hasTimer(busy), "first capacity timer");
  await busy.signal("pauseRoom");
  await stopWorker();
  for (let i=0;i<3;i++) { message("busy","???"); await busy.signal("wake"); }
  message("available","hello"); await room("available");
  message("quota","hello"); await room("quota");
  message("daily-reset","hello"); const reset = await room("daily-reset");
  await startWorker();
  await waitFor(() => rooms.available.writes.length && rooms.quota.writes.length, "other rooms");
  assert.match(rooms.quota.writes[0].text,/quota/);
  assert.equal(rooms.available.writes[0].text,"ready");
  await waitFor(() => hasTimer(reset), "provider reset window");
  const resetTimer = (await reset.fetchHistory()).events.find(e => e.timerStartedEventAttributes);
  assert.ok(Number(resetTimer.timerStartedEventAttributes.startToFireTimeout.seconds) >= 86_400);
  assert.equal(rooms["daily-reset"].cursor,0);
  await waitFor(async () => (await busy.fetchHistory()).events.some(e => e.timerFiredEventAttributes), "paused retry");
  assert.equal(beforeTools,1);
  await busy.signal("resumeRoom");
  await waitFor(() => afterTools >= 3, "repeated post-tool refusals");
  assert.equal(rooms.busy.cursor,0);
  assert.equal(rooms.busy.writes.length,0);
  assert.deepEqual(observed,[["first"],["first","???","???","???"]]);
  await waitFor(() => rooms.busy.writes.length, "capacity to return");
  assert.deepEqual(rooms.busy.writes,[{cursor:4,text:"one answer"}]);
  assert.equal(toolOps.filter(op => op[1] === "edit_persona").length,1);

  const job = await client.workflow.start("JobWorkflow", {workflowId:queue+"/job",taskQueue:queue,
    args:[{roomId:queue+"/job-room",jobId:queue+"/job",objective:"write the report"}]});
  handles.push(job);
  await waitFor(() => hasTimer(job), "job capacity timer");
  await job.signal("steer",{id:"correction",text:"use blue"});
  await job.result();
  assert.equal(jobStates.at(-1).detail,"blue");
  assert.ok(jobStates.some(s=>s.status==="running" && s.detail.includes("Report verified")));
  assert.equal(toolOps.filter(op => op[1] === "shell").length,1);
  console.log("429 mailbox coalescing, worker replacement, concurrent rooms, post-tool retries and job steering passed.");
} finally {
  await Promise.allSettled(handles.map(h => h.cancel()));
  await stopWorker();
  await native.close(); await connection.close();
}
