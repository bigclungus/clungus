// Use a dedicated, disposable Temporal server. Workers poll the real Clungus queues.
// Supply CLUNGUS_SMOKE_DATABASE_URL and CLUNGUS_SMOKE_TEMPORAL_ADDRESS after building.
import assert from "node:assert/strict";
import { exerciseFeedback } from "./feedback-smoke.mjs";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client, Connection } from "@temporalio/client";
import { bundleWorkflowCode, DefaultLogger, NativeConnection, Runtime, Worker } from "@temporalio/worker";
import { Pool } from "pg";
import { assertAllowed, initControl } from "../dist/packages/operator/src/control.js";
import { createInferenceScheduler } from "../dist/packages/harness/src/inference.js";
import { activitiesFor } from "../dist/packages/runtime/src/activities.js";
import { archiveJobRuns } from "../dist/packages/runtime/src/job-history.js";
import { dispatchOne } from "../dist/packages/runtime/src/dispatch.js";
import { Store } from "../dist/packages/storage/src/index.js";
import { exerciseJobCards } from "./job-cards-smoke.mjs";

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
const question = "Which shade of blue?";
const banter = "the pigeon union is meeting again";
const deliveries = [];
const shellDir = await mkdtemp(join(tmpdir(),"clungus-stop-"));
const stopTarget = "discord:"+parent.channelId+"/stop-fixture";
const stopCommand = "grep -n 'fixture-private-pattern' /dev/null || true; echo $$ > shell.pid; sleep 180 & echo $! > child.pid; echo 'fixture build is compiling'; wait";
const diffCommand = "git -c color.ui=false diff --no-index -- before.ts after.ts";
const foregroundRequest="foreground timeout fixture";
const foregroundCommand="printf 'partial foreground work\\n' > foreground.txt; sleep 180 & echo $! > foreground.pid; wait";
const verifyForegroundCommand="cat foreground.txt";
const foregroundReceipt=Promise.withResolvers();
const overnightRequest="clung did u dream anything useful";
const overnightObjective="Check overnight dream runs";
const overnightFinish=Promise.withResolvers();
const working = new Set();
const gate = Promise.withResolvers();
const closing = Promise.withResolvers();
const finish = Promise.withResolvers();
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
async function modelStep({ messages, tools, roomLayout, purpose,jobRoomId,foregroundRoomId }) {
  if (purpose==="background_acknowledgement") {
    assert.deepEqual(tools,[]);
    const receipt=JSON.parse(messages.find(m=>m.role==="user" && m.content.startsWith('{"backgroundJobs":')).content);
    if (receipt.backgroundJobs[0].objective===foregroundRequest) {
      assert.match(receipt.handoffReason,/one-minute foreground work limit/);
      assert.match(receipt.backgroundJobs[0].jobId,/\/foreground$/);
      const shell=messages.filter(m=>m.role==="tool" && m.name==="shell");
      assert.deepEqual(shell.map(m=>m.id),["short","long","skipped"]);
      assert.match(shell[0].content,/quick-foreground-proof/);
      foregroundReceipt.resolve(receipt.backgroundJobs[0].jobId);
      return modelResult("I’ve done the first check and will follow up when the rest finishes.");
    }
    if (receipt.backgroundJobs[0].objective===overnightObjective) {
      assert.match(receipt.backgroundJobs[0].jobId,/\/foreground$/);
      assert.ok(messages.some(m=>m.role==="user" && m.content.includes(overnightRequest)));
      assert.ok(messages.some(m=>m.role==="tool" && m.name==="start_job" && m.content.includes(receipt.backgroundJobs[0].jobId)));
      return modelResult("checking what happened overnight. i’ll report back.");
    }
    assert.deepEqual(receipt.backgroundJobs.map(j=>j.objective),["red report","blue report"]);
    return modelResult("both jobs started");
  }
  const current=messages.filter(m=>m.role==="user").at(-1)?.content??"";
  if (!jobRoomId && current.includes(overnightRequest) && foregroundRoomId && !messages.some(m=>m.role==="tool")) {
    const sourceSeq=JSON.parse(current.split("\n").find(line=>line.startsWith("{") && line.includes(overnightRequest))).seq;
    return modelResult("",[{name:"start_job",id:"overnight",args:{objective:overnightObjective,sourceSeq,followUpHere:true}}]);
  }
  if (jobRoomId && messages.some(m=>m.role==="user" && m.content===overnightObjective)) {
    await overnightFinish.promise;
    return modelResult("One overnight dream left a verified follow-up.");
  }
  if (!jobRoomId && current.includes(foregroundRequest) && foregroundRoomId && !messages.some(m=>m.role==="tool")) {
    assert.ok(tools.some(t=>t.name==="write_file"));
    return modelResult("",[
      {name:"shell",id:"short",args:{command:"echo quick-foreground-proof"}},
      {name:"shell",id:"long",args:{command:foregroundCommand}},
      {name:"shell",id:"skipped",args:{command:"touch ran-after-deadline"}},
    ]);
  }
  if (jobRoomId && messages.some(m=>m.role==="user" && m.content===foregroundRequest)) {
    assert.ok(!tools.some(t=>t.name==="create_thread" || t.name==="post_thread_update"));
    const r=messages.find(m=>m.role==="tool" && m.name==="shell");
    if (r) {
      assert.match(r.content,/partial foreground work/);
      return modelResult("Verified and continued the foreground work.");
    }
    assert.ok(messages.some(m=>m.role==="user" && /quick-foreground-proof/.test(m.content) &&
      /partial changes/.test(m.content) && /foreground\.txt/.test(m.content)));
    return modelResult("",[{name:"shell",id:"verify-foreground",args:{command:verifyForegroundCommand}}]);
  }
  if (purpose === "background_requests") {
    const pending = JSON.parse(messages.at(-1).content).pending;
    return modelResult("",[{id:"classify",name:"assign_work",
      args:{assignments:pending.map(row=>({seq:row[0],executor:row[2]===request ? "worker" : "chat"}))}}]);
  }
  if (jobRoomId && tools.some(tool => tool.name === "shell")) {
    if (messages.some(m=>m.role==="user" && m.content==="card guidance fixture")) {
      if (!messages.some(m=>m.role==="user" && m.content.includes("Explicit job guidance") && m.content.includes(guidance)))
        return modelResult("",[{name:"wait_for_input",id:"wait",args:{reason:"Which color should the card fixture use?"}}]);
      if (!messages.some(m=>m.role==="tool" && m.name==="read_history"))
        return modelResult("",Array.from({length:12},(_,i)=>({name:"read_history",id:"page-"+i,args:{}})));
      return modelResult("Card fixture finished violet");
    }
    if (messages.some(m=>m.role==="user" && m.content==="inspect the large patch")) {
      const page = messages.find(m=>m.role==="tool" && m.name==="read_job_history");
      if (page) {
        assert.match(JSON.parse(page.content).fragment,/FIRST_DIAGNOSTIC/);
        return modelResult("Verified the diagnostic at the beginning of the patch.");
      }
      const shell = messages.find(m=>m.role==="tool" && m.name==="shell");
      if (!shell) return modelResult("",[{name:"shell",id:"diff",args:{command:diffCommand}}]);
      assert.ok(!shell.content.includes("FIRST_DIAGNOSTIC"));
      const receipt = JSON.parse(shell.content.split("\nExcerpt of step")[0]);
      return modelResult("",[{name:"read_job_history",id:"older-output",args:{outputRef:receipt.outputArchive.ref}}]);
    }
    if (messages.some(m=>m.role==="user" && m.content==="stop fixture"))
      return modelResult("",[{name:"shell",id:"long-shell",args:{command:stopCommand}}]);
    if (messages.some(m=>m.role==="user" && m.content==="scheduled check")) {
      if (messages.some(m=>m.role==="user" && m.content.includes("scheduled check is due"))) return modelResult("timed check finished");
      return modelResult("",[{name:"wait_for_input",id:"timer",args:{
        reason:"Recheck once the artifact is due",resumeAt:new Date(Date.now()+3000).toISOString(),
      }}]);
    }
    const objective = messages.find(m => ["red report", "blue report"].includes(m.content))?.content;
    assert.ok(objective, "worker receives objective");
    const history = messages.find(m => m.role === "tool" && m.name === "read_history");
    if (!history) return modelResult("", [{ name: "read_history", id: "history", args: {} }]);
    assert.ok(history.content.includes(request), "worker can read the original Discord request");
    const revised = messages.some(m => m.role === "user" && m.content.includes("Explicit job guidance")
      && m.content.includes(guidance));
    if (objective === "blue report" && !revised) {
      return modelResult("",[{name:"wait_for_input",id:"question",args:{reason:question}}]);
    }
    if (objective === "red report" && !messages.some(m=>m.role==="tool" && m.name==="shell")) {
      return modelResult("",[{name:"shell",id:"long-command",args:{command:"simulate-long-command"}}]);
    }
    return modelResult(revised ? "finished violet" : `finished ${objective}`);
  }
  const last = messages.at(-1);
  if (last.role==="tool" && last.content.includes("Foreground lookup budget reached")) {
    assert.deepEqual(messages.filter(m=>m.role==="tool").map(m=>[m.name,!!m.isError]),
      [["read_history",false],["read_around",false],["read_history",true]]);
    assert.ok(!tools.some(t=>["search_history","read_history","read_around","open_attachment"].includes(t.name)));
    assert.ok(tools.some(t=>t.name==="start_job"));
    return modelResult(banter);
  }
  if (last.role === "tool") {
    assert.ok(!last.isError, last.content);
    if (last.name === "start_job" && !last.content.startsWith("Existing job")) {
      return modelResult("", [{name:"start_job",id:"red-again",args:{sourceSeq:1,deliverable:1,objective:"red report, reworded"}}]);
    }
    return modelResult(last.name === "start_job" ? "both jobs started" : "steering processed");
  }
  const events = last.content.split("\n").filter(line=>line.startsWith("{")).map(line => JSON.parse(line));
  if (events.some(e=>e.content==="stop the fixture")) {
    assert.ok(tools.some(t=>t.name==="stop_job"));
    return modelResult("",[{name:"stop_job",id:"stop",args:{jobId:stopTarget}}]);
  }
  if (events.some(event=>event.content===banter)) {
    return modelResult("",[
      {name:"read_history",id:"quick-1",args:{}},{name:"read_around",id:"quick-2",args:{seq:1}},
      {name:"read_history",id:"excess",args:{}},
    ]);
  }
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

async function until(description, ready, limit=45_000) {
  const deadline = Date.now() + limit;
  const send = async (route, text, id) => {
    deliveries.push({ route, text, id });
    return `fake-discord-${id}`;
  };
  while (!await ready()) {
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
  await exerciseFeedback(pool,store);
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
  let chatOptions, jobOptions;
  for (const [taskQueue, kind] of [["clungus-chat", "chat"], ["clungus-jobs", "job"]]) {
    const activities = { ...activitiesFor(kind, store, pool, scheduler, [parent.channelId],client), modelStep };
    const writeState = activities.jobState;
    activities.jobState = async input => {
      if (input.status==="completed" && input.objective==="scheduled check") {
        closing.resolve();
        await finish.promise;
      }
      return writeState(input);
    };
    const realTool = activities.toolStep;
    activities.toolStep = async op => {
      if (op.name !== "shell") return realTool(op);
      if ([stopCommand,diffCommand,verifyForegroundCommand].includes(op.args.command)) return realTool(op);
      assert.equal(kind,"job");
      assert.equal(op.args.command,"simulate-long-command");
      working.add("red report");
      await gate.promise;
      return JSON.stringify({status:"completed",exitCode:0,output:"done"});
    };
    const options = { connection: native, taskQueue, workflowBundle, activities };
    if (kind === "chat") chatOptions = options;
    else jobOptions = options;
    runWorker(await Worker.create(options));
  }
  await message(thread, request, "initial");
  await message(thread, request, "initial"); // Discord reconnect redelivery
  await until("one blocked shell and one parked job", () => working.has("red report") && heard(thread,question) && heard(thread,"both jobs started"));
  const reader = activitiesFor("chat",store,pool,scheduler,[],client);
  const red = (await pool.query("SELECT job_id,detail FROM clungus_jobs WHERE objective='red report'")).rows[0];
  assert.match(red.detail,/calling shell/);
  const read = (args,roomId="discord:"+thread.channelId) => reader.toolStep({roomId,operationId:"read",name:"read_job_history",args:{jobId:red.job_id,...args}});
  const live = JSON.parse(await read({query:"scheduled shell"}));
  assert.ok(live.pending.some(a=>a.type==="toolStep"));
  assert.ok(live.events.some(e=>e.preview.includes("simulate-long-command")));
  assert.match(await read({},"discord:"+parent.channelId),/No matching job/);
  await assert.rejects(read({offset:43}),{type:"ToolInputError"});
  workers[0].shutdown();
  await runs[0];
  await message(thread, banter);
  await message(parent, "hello from main");
  runWorker(await Worker.create(chatOptions));
  await until("chat in both rooms while jobs are held", () =>
    heard(thread, banter) && heard(parent, "hello from main"));
  gate.resolve();
  await until("red report finished",()=>heard(thread,"finished red report"));
  workers[1].shutdown();
  await runs[1];
  await message(thread, guidance); // The job worker stays offline until chat has answered.
  await until("the room forwards the change", () => heard(thread, "steering processed"));
  assert.equal((await pool.query("SELECT status FROM clungus_jobs WHERE objective='blue report'")).rows[0].status,"waiting");
  const roomHistory = await client.workflow.getHandle(`room:discord:${thread.channelId}`).fetchHistory();
  assert.ok(!roomHistory.events.some(e=>Number(e.timerStartedEventAttributes?.startToFireTimeout?.seconds)===5),
    "foreground scheduled a timer to wait for the job worker");
  runWorker(await Worker.create(jobOptions));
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
  const jobId = roomId+"/timed";
  const timed = await client.workflow.start("JobWorkflow",{workflowId:"job:"+jobId,taskQueue:"clungus-jobs",
    workflowExecutionTimeout:"45 seconds",args:[{roomId,jobId,objective:"scheduled check"}]});
  await Promise.race([closing.promise,sleep(30000,undefined,{ref:false}).then(()=>{throw Error("Timed wait failed to resume");})]);
  const late = {id:"late-guidance",text:"Follow up",reportRejection:true};
  await timed.signal("steer",late);
  await timed.signal("steer",late);
  await until("closing job reports an unapplied update",()=>heard(thread,"Guidance arrived while the job was closing."));
  finish.resolve();
  await timed.result();
  const stopArchive = new AbortController();
  const scan = archiveJobRuns(client,pool,stopArchive.signal);
  try {
    const deadline = Date.now()+15000;
    while (!(await pool.query("SELECT 1 FROM clungus_job_runs WHERE job_id=$1 AND run_id=$2",[red.job_id,live.runId])).rowCount) {
      if (Date.now()>deadline) throw Error("Closed job run was not archived");
      await sleep(100);
    }
    const archived = JSON.parse(await read({runId:live.runId,query:"returned shell"}));
    const receipt = JSON.parse(await read({runId:live.runId,eventId:archived.events[0].id}));
    assert.equal(JSON.parse(receipt.fragment).output,"done");
    const status = JSON.parse(await reader.toolStep({roomId,operationId:"status-closed",name:"job_status",args:{jobId:red.job_id}}));
    assert.equal(status.receiptsRunId,live.runId);
    assert.ok(status.recentReceipts.some(r=>r.request.includes("simulate-long-command") && JSON.parse(r.result).output==="done"));
  } finally {stopArchive.abort();await scan;}
  assert.equal((await pool.query("SELECT 1 FROM clungus_events WHERE room_id=$1 AND source_id=$2",[roomId,jobId+"/wait/0"])).rowCount,0);
  assert.equal((await pool.query("SELECT 1 FROM clungus_events WHERE room_id=$1 AND source_id=$2",[roomId,jobId+"/rejected/late-guidance"])).rowCount,1);
  const seed = {roomId,objective:"retry fixture"};
  await store.jobState({...seed,jobId:"original",status:"failed",detail:"ModelOutputError: truncated"});
  await store.jobState({...seed,jobId:"attempt",retryOf:"original",status:"running",detail:""});
  await store.jobState({...seed,jobId:"attempt",retryOf:"original",status:"running",detail:"File verified",milestone:true});
  await store.jobState({...seed,jobId:"attempt",retryOf:"original",status:"running",detail:"Second result",milestone:true});
  await store.jobState({...seed,jobId:"attempt",status:"running",detail:""});
  assert.equal((await store.lookupJob(roomId,"original",true)).detail,"Second result");
  assert.equal((await store.lookupJob(roomId,"original")).status,"failed");
  assert.equal((await pool.query("SELECT 1 FROM clungus_events WHERE room_id=$1 AND metadata->>'jobMilestone'='true'",[roomId])).rowCount,1);
  if (process.platform === "linux") {
    Object.assign(process.env,{CLUNGUS_WORKSPACE:shellDir,CLUNGUS_STATE_DIR:shellDir,CLUNGUS_ENABLE_SHELL:"true"});
    const owner = "discord:"+parent.channelId;
    const target = await client.workflow.start("JobWorkflow",{workflowId:"job:"+stopTarget,taskQueue:"clungus-jobs",
      args:[{roomId:owner,jobId:stopTarget,threadRoomId:roomId,objective:"stop fixture"}]});
    await until("real child process",()=>readFile(join(shellDir,"child.pid"),"utf8").catch(e=>{
      if (e.code!=="ENOENT") throw e;
      return "";
    }));
    await until("chat can inspect output while the job is still running",async()=>{
      const snapshot = JSON.parse(await reader.toolStep({roomId,operationId:"inspect-live",name:"job_status",args:{jobId:stopTarget}}));
      return snapshot.pending.some(a=>a.shell?.outputTail.includes("fixture build is compiling"));
    });
    await message(thread,"stop the fixture");
    await until("Temporal stop receipt",()=>heard(thread,"Stop requested for “stop fixture”"));
    await until("terminal confirmation in progress thread",()=>heard(thread,"Stopped the job “stop fixture”"));
    assert.equal((await target.describe()).status.name,"CANCELLED");
    const running = async file => {
      const pid = (await readFile(join(shellDir,file),"utf8")).trim();
      const stat = await readFile("/proc/"+pid+"/stat","utf8").catch(e=>{if(e.code!=="ENOENT")throw e;return ""});
      return Boolean(stat && !stat.includes(") Z "));
    };
    assert.equal(await running("shell.pid"),false);
    assert.equal(await running("child.pid"),false);
    await message(parent,"stop the fixture");
    await until("already closed receipt",()=>heard(parent,"already closed (cancelled)"));
    assert.equal(deliveries.filter(d=>d.text.startsWith("Stopped the job “stop fixture”")).length,1);
    const lines = Array.from({length:24000},(_,i)=>`export const line${i} = "new implementation ${i}";`).join("\n");
    await writeFile(join(shellDir,"before.ts"),"// FIRST_DIAGNOSTIC\nold implementation\n");
    await writeFile(join(shellDir,"after.ts"),lines);
    const diffJob = roomId+"/large-diff";
    const handle = await client.workflow.start("JobWorkflow",{workflowId:"job:"+diffJob,taskQueue:"clungus-jobs",
      workflowExecutionTimeout:"60 seconds",args:[{roomId,jobId:diffJob,objective:"inspect the large patch"}]});
    await handle.result();
    assert.match((await store.lookupJob(roomId,diffJob)).detail,/Verified the diagnostic/);
    const readOutput = (args,room=roomId)=> reader.toolStep({roomId:room,operationId:"inspect-diff",name:"read_job_history",
      args:{jobId:diffJob,outputRef:"step/0/0",...args}});
    const firstPage = JSON.parse(await readOutput({}));
    assert.match(firstPage.fragment,/FIRST_DIAGNOSTIC/);
    assert.ok(firstPage.totalBytes>firstPage.retainedBytes && firstPage.retainedBytes===1024*1024);
    const next = JSON.parse(await readOutput({offset:firstPage.nextOffset}));
    assert.equal(next.offset,firstPage.nextOffset);
    assert.ok(next.fragment.length && !next.fragment.includes("FIRST_DIAGNOSTIC"));
    assert.match(await readOutput({},owner),/No matching job/);
    await assert.rejects(readOutput({outputRef:"../../etc/passwd"}),/Use the outputRef/);
    console.log(`Recovered the beginning of a ${firstPage.totalBytes}-byte Git diff from job and chat history; retained ${firstPage.retainedBytes} bytes outside Temporal.`);
    await exerciseJobCards({client,pool,store,parent,thread,until,heard,guidance});
    const began=Date.now();
    await message(thread,foregroundRequest);
    await until("real foreground shell started",()=>readFile(join(shellDir,"foreground.pid"),"utf8").catch(e=>{
      if(e.code!=="ENOENT")throw e; return "";
    }));
    await message(parent,"other thread during foreground");
    await until("unrelated room stays responsive",()=>heard(parent,"other thread during foreground"),15_000);
    await until("model-written handoff acknowledgement",()=>heard(thread,"I’ve done the first check"),78_000);
    assert.ok(Date.now()-began>=59_000);
    const handoff=(await pool.query("SELECT job_id FROM clungus_jobs WHERE objective=$1",[foregroundRequest])).rows;
    assert.equal(handoff.length,1);
    assert.equal(await foregroundReceipt.promise,handoff[0].job_id);
    await until("job outcome",()=>heard(thread,"Verified and continued the foreground work."));
    assert.equal((await store.lookupJob(roomId,handoff[0].job_id)).status,"completed");
    assert.equal((await store.lookupJob(roomId,handoff[0].job_id)).threadRoomId,null);
    assert.equal((await pool.query("SELECT 1 FROM clungus_job_cards WHERE job_id=$1",[handoff[0].job_id])).rowCount,0);
    assert.equal(await running("foreground.pid"),false);
    await assert.rejects(readFile(join(shellDir,"ran-after-deadline")),{code:"ENOENT"});
    await message(thread,overnightRequest);
    await until("acknowledgement before background result",()=>heard(thread,"checking what happened overnight"));
    assert.equal(heard(thread,"One overnight dream left a verified follow-up."),false);
    const overnight=(await pool.query("SELECT job_id,thread_room_id FROM clungus_jobs WHERE objective=$1",[overnightObjective])).rows;
    assert.equal(overnight.length,1);
    assert.match(overnight[0].job_id,/\/foreground$/);
    assert.equal(overnight[0].thread_room_id,null);
    assert.equal((await pool.query("SELECT 1 FROM clungus_job_cards WHERE job_id=$1",[overnight[0].job_id])).rowCount,0);
    overnightFinish.resolve();
    await until("overnight findings in the original conversation",()=>heard(thread,"One overnight dream left a verified follow-up."));
    console.log("Passed the real foreground deadline, process teardown, partial-work handoff, model receipt, and normal job completion.");
  }
  console.log("Passed duplicate delivery, chat during a blocked shell, durable input waits, offline job steering, worker restart and thread-bound completion.");
} finally {
  gate.resolve();
  finish.resolve();
  overnightFinish.resolve();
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
  await rm(shellDir,{recursive:true,force:true});
  await pool.end();
  try {
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  } finally {
    await admin.end();
  }
}
