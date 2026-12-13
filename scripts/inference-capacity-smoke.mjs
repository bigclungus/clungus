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
for (const name of ["busy", "available", "quota", "daily-reset", "notification", "closed"]) rooms[name] = { events: [], writes: [], cursor: 0 };
const toolOps = [], observed = [], jobStates = [];
let beforeTools = 0, afterTools = 0, jobRefusals = 0;
let longJobRounds = 0;
let repeatedReads = 0, sawWarning = false, summaryRequests = 0;
const capacity = () => ApplicationFailure.nonRetryable("HTTP 429", "InferenceCapacity", {retryAfterMs: 10});
const memory = roomId => ({ roomId, firstSeq:null, throughSeq:0, recent:[], summaries:[], evidence:[], state: roomId });
const message = (room, content) => rooms[room].events.push({ seq: rooms[room].events.length + 1, authorName: "O", content });
function call(name, args) {
  return { text:"", calls:[{id:name, name, args}], assistant:{role:"assistant", content:[{type:"toolCall",id:name,name,arguments:args}]} };
}
function shells(...commands) {
  const calls=commands.map((command,index)=>({id:"shell"+index,name:"shell",args:{command}}));
  return {text:"",calls,assistant:{role:"assistant",content:calls.map(c=>({type:"toolCall",id:c.id,name:c.name,arguments:c.args}))}};
}
const receiptRooms=["repeating-job","verification-job","mixed-work","new-action","changed-check"];
const scheduleCheck="temporal schedule list";
const siteCheck='curl -s http://fixture.invalid | grep haiku || echo "No matching text"';
const gitCheck="git status --short";
const activities = {
  async compactJobContext({objective,evidence}) {
    assert.ok(evidence.length);
    summaryRequests++;
    return "Continuation notes for "+objective+": "+evidence[0];
  },
  async loadRoom(id) {
    const room = rooms[id];
    return { cursor: room.cursor, events: room.events.filter(e => e.seq > room.cursor), context:"", memory:memory(id) };
  },
  async finishTurn({roomId,cursor,text}) {
    rooms[roomId].writes.push({cursor,text});
    rooms[roomId].cursor = cursor;
  },
  async toolStep(op) {
    toolOps.push([op.roomId,op.name,op.operationId]);
    if (receiptRooms.includes(op.roomId)) {
      let output="No matching schedule.";
      if (op.args.command===siteCheck) output="No matching text";
      if (op.args.command===gitCheck) output=Number(op.operationId.split("/step/")[1].split("/")[0])>=3?" M index.html":"";
      return JSON.stringify({status:"completed",exitCode:0,output});
    }
    return "recorded";
  },
  async jobState(input) { jobStates.push(input); },
  async lookupJob(roomId, jobId) {
    assert.equal(roomId, "closed");
    return {jobId, status:"needs_attention", detail:"Recorded blocker.", objective:"fixture"};
  },
  async loadJobMemory(roomId) { return memory(roomId); },
  async modelStep({messages,tools,roomLayout,round}) {
    const room = messages[roomLayout.stateIndex].content;
    const result = text => ({text,calls:[]});
    if (receiptRooms.includes(room)) {
      if (messages.some(m=>m.role==="user" && m.content.includes("close the investigation")))
        return result("Closed after guidance");
      assert.ok(tools.some(t=>t.name==="shell") && tools.some(t=>t.name==="read_job_history"));
      const review=messages.some(m=>m.role==="user" && m.content.includes("Review the outcome using your tool results"));
      if (room==="mixed-work") {
        assert.equal(review,false,"A write in the same batch invalidated old readbacks");
        if (round===2) return shells(gitCheck,"touch index.html");
        if (round<4) return shells(gitCheck);
        return result("Edited the remaining file and checked git status");
      }
      if (room==="changed-check") {
        // A previously seen read changes after a duplicate in the same batch.
        if (round<2) return shells(scheduleCheck,gitCheck);
        if (round===2) return shells(gitCheck);
        if (round===3) return shells(scheduleCheck,gitCheck);
        assert.equal(review,false,"A changed git status invalidated old readbacks");
        return result("Observed the file change");
      }
      if (room==="new-action" && round===4) {
        assert.equal(review,false);
        return result("Verified the remaining artifact");
      }
      if (review && room==="new-action") return shells("cat published.html");
      if (review && room==="verification-job") return result("Only the dream schedule exists. The page has no haiku.");
      if (messages.some(m=>m.role==="user" && m.content.includes("Repeated observation:"))) sawWarning=true;
      if (room==="repeating-job") repeatedReads++;
      return shells(scheduleCheck,siteCheck);
    }
    if (room === "truncated-job") {
      if (!messages.some(m=>m.role==="tool" && m.name==="shell")) return call("shell",{command:"fixture"});
      if (messages.some(m=>m.role==="user" && m.content.includes("finish from the existing file"))) return result("Recovered");
      truncatedAttempts.push(round);
      throw ApplicationFailure.nonRetryable("Model output was truncated","ModelOutputError");
    }
    if (room === "long-job") {
      if (longJobRounds>=24) assert.ok(messages.some(m=>m.role==="user" && m.content.includes("Continuation notes for verify 27 fixtures")));
      assert.ok(!tools.some(t => t.name === "record_progress"));
      assert.ok(!messages.some(m => typeof m.content === "string" && /record_progress|before round 24/.test(m.content)));
      if (longJobRounds === 27) return result("27 steps completed");
      return call("shell",{command:"verify fixture " + ++longJobRounds});
    }
    if (room === "notification" || room === "closed") {
      const receipt = messages.find(m => m.role === "tool" && m.name === "steer_job");
      if (receipt) return result(receipt.content);
      const offered = tools.map(t => t.name);
      assert.equal(offered.includes("steer_job"),room === "closed");
      assert.equal(offered.includes("start_job"),room === "closed");
      // Exercise dispatch as well as the advertised schema with an unoffered tool call.
      return call("steer_job",{jobId:room+"/old",text:"try again"});
    }
    if (tools.some(t => t.name === "shell")) {
      if (!messages.some(m => m.role === "tool" && m.name === "shell")) return call("shell",{command:"fixture"});
      if (++jobRefusals === 1) throw capacity();
      if (jobRefusals === 2) throw ApplicationFailure.nonRetryable("Model output was truncated","ModelOutputError");
      assert.ok(messages.some(m=>m.role==="user" && m.content.includes("one smaller edit")));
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
const truncatedAttempts = [];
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
  assert.equal(toolOps.filter(op => op[1] === "shell").length,1);

  const longJob = await client.workflow.start("JobWorkflow",{workflowId:queue+"/long-job",taskQueue:queue,
    args:[{roomId:"long-job",jobId:"long-job/1",objective:"verify 27 fixtures"}]});
  handles.push(longJob);
  await longJob.result();
  assert.equal(jobStates.at(-1).detail,"27 steps completed");
  const initialRun = client.workflow.getHandle(longJob.workflowId,longJob.firstExecutionRunId);
  assert.ok((await initialRun.fetchHistory()).events.some(e => e.workflowExecutionContinuedAsNewEventAttributes));
  assert.equal(toolOps.filter(([id,name]) => id === "long-job" && name === "shell").length,27);
  assert.ok(summaryRequests>0);
  const repeated = await client.workflow.start("JobWorkflow",{workflowId:queue+"/repeating-job",taskQueue:queue,
    args:[{roomId:"repeating-job",jobId:"repeating-job/1",objective:"inspect the missing schedule"}]});
  handles.push(repeated);
  await waitFor(()=>jobStates.some(s=>s.roomId==="repeating-job" && s.status==="waiting"),"repeated readbacks to park");
  assert.equal(repeatedReads,4);
  assert.equal(toolOps.filter(([id])=>id==="repeating-job").length,6,"fourth identical batch was never dispatched");
  assert.ok(sawWarning);
  assert.match(jobStates.filter(s=>s.roomId==="repeating-job").at(-1).detail,/same result at steps/);
  await repeated.signal("steer",{id:"finished",text:"close the investigation",reportRejection:true});
  await repeated.result();
  assert.equal(jobStates.at(-1).detail,"Closed after guidance");
  for (const [id,expected] of [
    ["mixed-work","Edited the remaining file and checked git status"],
    ["changed-check","Observed the file change"],
    ["new-action","Verified the remaining artifact"],
    ["verification-job","Only the dream schedule exists. The page has no haiku."],
  ]) {
    const h=await client.workflow.start("JobWorkflow",{workflowId:queue+"/"+id,taskQueue:queue,
      args:[{roomId:id,jobId:id+"/1",objective:id}]});
    handles.push(h);
    await h.result();
    assert.equal(jobStates.filter(s=>s.roomId===id).at(-1).detail,expected);
  }

  const truncated = await client.workflow.start("JobWorkflow",{workflowId:queue+"/truncated",taskQueue:queue,
    args:[{roomId:"truncated-job",jobId:"truncated-job/1",objective:"edit a file"}]});
  handles.push(truncated);
  await waitFor(()=>jobStates.some(s=>s.roomId==="truncated-job" && s.status==="waiting"),"resumable truncation");
  assert.deepEqual(truncatedAttempts,[1,1,1]);
  assert.ok(jobStates.some(s=>s.roomId==="truncated-job" && s.detail.startsWith("Step 1: calling shell")));
  assert.ok(jobStates.some(s=>s.roomId==="truncated-job" && s.detail.includes("awaiting inference. Recent tools")));
  assert.equal((await truncated.describe()).status.name,"RUNNING");
  await truncated.signal("steer",{id:"narrower",text:"finish from the existing file",reportRejection:true});
  await truncated.result();
  assert.equal(jobStates.at(-1).detail,"Recovered");
  assert.equal(toolOps.filter(([id,name])=>id==="truncated-job" && name==="shell").length,1);

  for (const [name,kind] of [["notification","job_result"],["closed","inbound"]]) {
    rooms[name].events.push({seq:1,kind,authorName:"fixture",content:"status"});
    await room(name);
    await waitFor(() => rooms[name].writes.length, name);
  }
  assert.match(rooms.notification.writes[0].text,/Steering requires a current human message/);
  assert.match(rooms.closed.writes[0].text,/closed \(needs_attention\).*Recorded blocker/);
  console.log("Inference capacity, steering, checkpoint-free continuation and notification handling passed.");
} finally {
  await Promise.allSettled(handles.map(h => h.cancel()));
  await stopWorker();
  await native.close(); await connection.close();
}
