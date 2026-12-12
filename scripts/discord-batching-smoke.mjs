// Build first and set CLUNGUS_SMOKE_TEMPORAL_ADDRESS to a disposable Temporal.
// Optionally point CLUNGUS_SMOKE_PREVIOUS_WORKFLOWS at the previous build's workflows.js.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client, Connection } from "@temporalio/client";
import { bundleWorkflowCode, DefaultLogger, NativeConnection, Runtime, Worker } from "@temporalio/worker";

const address = process.env.CLUNGUS_SMOKE_TEMPORAL_ADDRESS;
assert.ok(address, "Set CLUNGUS_SMOKE_TEMPORAL_ADDRESS.");
const logger = new DefaultLogger("ERROR");
Runtime.install({ logger });
const queue = "discord-batching-" + randomUUID();
const connection = await Connection.connect({ address });
const native = await NativeConnection.connect({ address });
const client = new Client({ connection });
const workflowBundle = await bundleWorkflowCode({
  workflowsPath: fileURLToPath(new URL("../dist/packages/workflows/src/workflows.js", import.meta.url)), logger,
});
const rooms = new Map();
const handles = [];
const unblock = Promise.withResolvers();
const activities = {
  async loadRoom(roomId) {
    const room = rooms.get(roomId);
    return { cursor: room.cursor, events: room.events.slice(room.cursor, room.cursor + 8), context: roomId };
  },
  async finishTurn({ roomId, cursor }) { rooms.get(roomId).cursor = cursor; },
  async modelStep({ messages }) {
    const roomId = messages[1].content;
    const room = rooms.get(roomId);
    room.prompts.push(messages[2].content.split("\n").map(line => JSON.parse(line).content));
    if (roomId === "discord:busy" && room.prompts.length === 1) await unblock.promise;
    return { text: "reply", calls: [] };
  },
};

let worker, running;
async function startWorker(bundle = workflowBundle) {
  worker = await Worker.create({ connection: native, taskQueue: queue, activities, workflowBundle: bundle });
  running = worker.run();
}
async function stopWorker() {
  if (!worker) return;
  worker.shutdown();
  await running;
  worker = undefined;
}
function add(room, content) {
  room.events.push({ seq: room.events.length + 1, authorName: "fixture", kind: "inbound", content });
}
async function newRoom(roomId, content) {
  const room = { cursor: 0, events: [], prompts: [] };
  rooms.set(roomId, room);
  add(room, content);
  room.handle = await client.workflow.signalWithStart("ConversationWorkflow", {
    workflowId: queue + "/" + roomId, taskQueue: queue, args: [{ roomId }], signal: "wake", signalArgs: [],
  });
  handles.push(room.handle);
  return room;
}
async function send(room, content) {
  add(room, content);
  await room.handle.signal("wake");
}
async function until(check, label) {
  const deadline = Date.now() + 8_000;
  while (!await check()) {
    if (Date.now() > deadline) throw Error("Timed out waiting for " + label);
    await sleep(20);
  }
}
const history = async room => (await room.handle.fetchHistory()).events;
const timers = events => events.filter(e => e.timerStartedEventAttributes);
const firstRead = events => events.find(e => e.activityTaskScheduledEventAttributes?.activityType?.name === "loadRoom");
const millis = ({ seconds, nanos }) => Number(seconds) * 1000 + (nanos ?? 0) / 1e6;
function timerDeadline(events, timer) {
  const task = events.find(e => String(e.eventId) === String(timer.timerStartedEventAttributes.workflowTaskCompletedEventId));
  const start = events.find(e => String(e.eventId) === String(task.workflowTaskCompletedEventAttributes.startedEventId));
  return millis(start.eventTime) + millis(timer.timerStartedEventAttributes.startToFireTimeout);
}

try {
  await startWorker();
  const short = await newRoom("discord:short", "earlier this taste");
  await until(async () => timers(await history(short)).length, "first collection timer");
  await sleep(130);
  await send(short, "year *");
  await sleep(180);
  await send(short, "^");
  await until(() => short.cursor === 3, "one reply to the burst");
  assert.deepEqual(short.prompts, [["earlier this taste", "year *", "^"]]);

  const busy = await newRoom("discord:busy", "first");
  await until(async () => timers(await history(busy)).length, "busy room's collection timer");
  const other = await newRoom("discord:other", "unrelated");
  for (let i = 0; !busy.prompts.length && i < 15; i++) {
    await sleep(160);
    if (!busy.prompts.length) await send(busy, "line " + i);
  }
  assert.ok(busy.prompts.length, "a continuous burst must dispatch without going quiet");
  const before = await history(busy);
  const starts = timers(before);
  // The dev server can deliver a fired timer late. Check the requested
  // deadlines against workflow time to test the cap independent of poll lag.
  const deadline = timerDeadline(before, starts.at(-1)) - timerDeadline(before, starts[0]) + 750;
  assert.ok(deadline >= 1_400 && deadline <= 1_550, "expected a 1.5s cap, got " + deadline + "ms");
  assert.ok(millis(firstRead(await history(other)).eventTime) < millis(firstRead(before).eventTime),
    "the unrelated room must not wait for the busy room");

  await send(busy, "while inference ran");
  await send(busy, "and another message");
  await sleep(850);
  unblock.resolve();
  await until(() => busy.cursor === busy.events.length, "messages queued during inference");
  assert.equal(busy.prompts.length, 2);
  assert.deepEqual(busy.prompts[1].slice(-2), ["while inference ran", "and another message"]);
  assert.equal(timers(await history(busy)).length, timers(before).length, "an elapsed window needs no extra timer");

  const previous = process.env.CLUNGUS_SMOKE_PREVIOUS_WORKFLOWS;
  if (previous) {
    await stopWorker();
    await Promise.all([short, busy, other].map(room => room.handle.terminate()));
    await startWorker(await bundleWorkflowCode({ workflowsPath: previous, logger }));
    const upgraded = await newRoom("discord:upgraded", "before upgrade");
    await until(() => upgraded.cursor === 1, "old worker reply");
    assert.equal(timers(await history(upgraded)).length, 0);
    await stopWorker();
    await startWorker();
    await send(upgraded, "after upgrade");
    await until(async () => timers(await history(upgraded)).length, "new timer on the existing workflow");
    await send(upgraded, "correction");
    await until(() => upgraded.cursor === 3, "batched reply after upgrade");
    assert.deepEqual(upgraded.prompts, [["before upgrade"], ["after upgrade", "correction"]]);
    await Worker.runReplayHistory({ workflowBundle }, await upgraded.handle.fetchHistory());
  }
  console.log("Discord burst, 1.5s cap, room concurrency, and pending-inference coalescing passed.");
} finally {
  unblock.resolve();
  await Promise.allSettled(handles.map(handle => handle.terminate()));
  await stopWorker();
  await Promise.all([native.close(), connection.close()]);
}
