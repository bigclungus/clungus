import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client, Connection } from "@temporalio/client";
import { DefaultLogger, NativeConnection, Runtime, Worker } from "@temporalio/worker";
import { craftControl, craftProgress, craftStatus, craftUpdates } from "../../../dist/packages/workflows/src/clungcraft.js";

const address = process.env.TEMPORAL_TEST_ADDRESS;
const workflowsPath = fileURLToPath(new URL("../../../dist/packages/workflows/src/clungcraft-workflow.js", import.meta.url));

function snapshot(previous, status, changes = {}) {
  return { ...previous, seq: previous.seq + 1, at: new Date().toISOString(), event: status, status, ...changes };
}

async function waitFor(check, label) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await sleep(25);
  }
  assert.fail("Timed out waiting for " + label);
}

test("Clungcraft recovers uncertain dispatch, pauses before new effects and continues across runs", {
  skip: !address && "Set TEMPORAL_TEST_ADDRESS to a disposable Temporal server",
  timeout: 90_000,
}, async t => {
  Runtime.install({ logger: new DefaultLogger("ERROR") });
  const taskQueue = "clungcraft-test-" + randomUUID();
  const connection = await Connection.connect({ address });
  t.after(() => connection.close());
  const native = await NativeConnection.connect({ address });
  t.after(() => native.close());
  const client = new Client({ connection });
  const mission = { goal: "Light the path" };
  const observations = [];
  const planned = [];
  const executed = [];
  const loseReply = Promise.withResolvers();
  const finishPlan = Promise.withResolvers();

  const activities = {
    async craftObserve(state, goal, previous) {
      observations.push(state);
      const memory = state?.memory ?? { ...goal, turn: 0, stalled: 0 };
      return {
        memory: { ...memory, pending: undefined, agenda: { stage: 2 } },
        snapshot: snapshot(previous, "planning", {objective:"Place a torch", checklist:[{label:"Light the path",status:"active"}]}),
        frame: { session: "fixture", seenAt: Date.now(), observation: {} },
      };
    },
    async craftPlan(state) {
      const turn = state.memory.turn + 1;
      planned.push(turn);
      if (turn === 2) await finishPlan.promise;
      const command = turn === 1 ? "put torch" : "move east";
      const actions = [{ turn, index: 0, command, label: command, status: "queued" }];
      return {
        ...state,
        memory: { ...state.memory, turn, pending: command },
        snapshot: snapshot(state.snapshot, "acting", { turn, actions }),
        plan: { lines: [command] },
      };
    },
    async craftExecute({ memory, snapshot: view, frame }) {
      executed.push(memory.turn);
      if (memory.turn === 1) {
        await loseReply.promise;
        throw new Error("lost dispatch acknowledgement");
      }
      return {
        memory: { ...memory, pending: undefined },
        snapshot: snapshot(view, "planning", { actions: [{ ...view.actions[0], status: "succeeded" }] }),
        frame: { ...frame, seenAt: Date.now() },
      };
    },
  };

  const worker = await Worker.create({ connection: native, taskQueue, workflowsPath, activities });
  await worker.runUntil(async () => {
    const handle = await client.workflow.start("ClungcraftWorkflow", {
      taskQueue, workflowId: taskQueue, args: [{ mission, turns: 65 }], workflowExecutionTimeout: "90 seconds",
    });
    let stopped = false;
    try {
      await waitFor(() => executed.length, "first dispatch");
      const queued = await handle.query(craftStatus);
      const running = snapshot(queued, "acting", { actions: [{ ...queued.actions[0], status: "running" }] });
      await handle.signal(craftProgress, running);
      assert.deepEqual(await handle.query(craftUpdates, queued.runId, queued.seq), [running]);
      loseReply.resolve();

      await waitFor(() => planned.includes(2), "new observation after losing the reply");
      assert.deepEqual(executed, [1]);
      const retry = observations[1];
      assert.equal(retry.memory.pending, "put torch");
      assert.equal(retry.plan, undefined);
      assert.equal(retry.frame, undefined);
      assert.equal(retry.snapshot.status, "retrying");
      assert.equal(retry.snapshot.actions[0].status, "unknown");

      // Pause while planning. This second command has never reached the bot.
      await handle.signal(craftControl, "pause");
      finishPlan.resolve();
      const paused = await waitFor(async () => {
        const view = await handle.query(craftStatus);
        return view.status === "paused" && view;
      }, "pause acknowledgement");
      assert.equal(paused.turn, 2);
      assert.equal(paused.actions[0].status, "skipped");
      assert.deepEqual(executed, [1]);
      await handle.signal(craftControl, "resume");

      // 65 fresh turns cross the 64-cycle Continue-As-New boundary.
      await waitFor(() => executed.includes(67), "continuation");
      const limit = await waitFor(async () => {
        const view = await handle.query(craftStatus);
        return view.status === "paused" && view;
      }, "turn limit");
      assert.equal(limit.goal, mission.goal);
      assert.equal(limit.runId, queued.runId);
      assert.ok(limit.seq > paused.seq);
      assert.notEqual((await handle.describe()).runId, handle.firstExecutionRunId);
      assert.deepEqual(executed, [1, ...Array.from({ length: 65 }, (_, i) => i + 3)]);
      assert.equal(observations[2].memory.pending, undefined);
      assert.equal(observations[2].plan, undefined);
      assert.equal(observations.at(-1).memory.turn, 64);
      assert.equal(observations.at(-1).memory.agenda.stage, 2);
      assert.equal(limit.objective, "Place a torch");
      assert.equal(limit.checklist[0].status, "active");
      assert.equal(observations.at(-1).frame, undefined);

      // Steering a parked run must leave it paused. Replayed chat requests
      // must not restore an obsolete goal after a newer message arrives.
      for (const change of [
        {goal:"Mine iron",requestId:"msg1"},
        {goal:"Build shelter",requestId:"msg2"},
        {goal:"Mine iron",requestId:"msg1"},
        {goal:"⛏".repeat(102),requestId:"oversize"},
      ]) await handle.signal("craftSteer", change);
      const steered = await handle.query(craftStatus);
      assert.equal(steered.goal, "Build shelter");
      assert.equal(steered.status, "paused");
      assert.equal(steered.currentGoal, steered.goal);
      assert.equal(steered.objective, undefined);
      assert.equal(steered.checklist, undefined);
      assert.equal(steered.turn, 67);

      await handle.signal(craftControl, "stop");
      const result = await handle.result();
      stopped = true;
      assert.equal(result.status, "stopped");
      assert.equal(result.turn, 67);
    } finally {
      loseReply.resolve();
      finishPlan.resolve();
      if (!stopped) await handle.terminate("fixture cleanup").catch(() => {});
    }
  });
});
