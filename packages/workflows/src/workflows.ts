import { ActivityFailure, CancelledFailure, WorkflowExecutionAlreadyStartedError } from "@temporalio/common";
import {
  ApplicationFailure,
  CancellationScope,
  ParentClosePolicy,
  allHandlersFinished,
  condition,
  continueAsNew,
  defineSignal,
  getExternalWorkflowHandle,
  isCancellation,
  patched,
  proxyActivities,
  setHandler,
  sleep,
  startChild,
  workflowInfo,
} from "@temporalio/workflow";
import type { HarnessMessage, ModelStepResult } from "../../harness/src/index.js";
import type { Activities, JobStatus } from "./activities.js";
import { bytes, excerpt, pack } from "./context.js";
import { assembleRoomPrompt } from "./room-memory.js";
import { conversationWorkflowId, jobWorkflowId, type JobInput, type RoomInput, type Steering } from "./protocol.js";
import { chatTools, jobTools, roomMemoryTools, jobMemoryTools } from "./tools.js";

export const wake = defineSignal("wake");
export const steer = defineSignal<[Steering]>("steer");
type Receipt = "accepted" | "closing" | "full";
const steerReceipt = defineSignal<[{ id: string; result: Receipt }]>("steerReceipt");
export const pauseJob = defineSignal("pauseJob");
export const resumeJob = defineSignal("resumeJob");
export const pauseRoom = defineSignal("pauseRoom");
export const resumeRoom = defineSignal("resumeRoom");

const db = proxyActivities<Pick<Activities, "loadRoom" | "finishTurn" | "loadJobContext" | "loadJobMemory" | "jobState">>({
  startToCloseTimeout: "30 seconds",
  retry: { maximumInterval: "30 seconds" },
});
const model = proxyActivities<Pick<Activities, "modelStep">>({
  startToCloseTimeout: "10 minutes",
  heartbeatTimeout: "30 seconds",
  retry: { maximumAttempts: 3 },
});
const history = proxyActivities<Pick<Activities, "toolStep">>({
  startToCloseTimeout: "30 seconds",
  retry: { maximumAttempts: 3 },
});
const effects = proxyActivities<Pick<Activities, "toolStep">>({
  startToCloseTimeout: "7 minutes",
  retry: { maximumAttempts: 1 },
});

type Call = ModelStepResult["calls"][number];
type BoundCall = (call: Call, index: number) => Promise<string>;
type Gate = () => Promise<void>;

class UncertainEffect extends Error {}

function gateFor(kind: "room" | "job", initial: boolean) {
  let paused = initial;
  setHandler(kind === "room" ? pauseRoom : pauseJob, () => { paused = true; });
  setHandler(kind === "room" ? resumeRoom : resumeJob, () => { paused = false; });
  return { wait: () => condition(() => !paused), paused: () => paused };
}

function requiredText(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== "string" || !value.trim()) throw new Error(`Missing ${key}.`);
  return value;
}

function readHistory(scope: RoomInput & { jobId?: string }, operationId: string, call: Call) {
  if (!["read_history", "search_history", "read_around"].includes(call.name)) throw new Error("Unknown tool.");
  return history.toolStep({ roomId: scope.roomId, ...(scope.jobId ? { jobId: scope.jobId } : {}),
    operationId, name: call.name, args: call.args });
}

async function dispatchShell(
  input: Parameters<Activities["toolStep"]>[0],
  gate: Gate,
  superseded: () => boolean,
  markInFlight: (value: boolean) => void,
) {
  let delay = 2_000;
  for (;;) {
    await gate();
    if (superseded()) return "Skipped before dispatch because new steering arrived.";
    markInFlight(true);
    try {
      const output = await effects.toolStep(input);
      markInFlight(false);
      return output;
    } catch (error) {
      const failure = error instanceof ActivityFailure ? error.cause : undefined;
      if (failure instanceof ApplicationFailure && failure.nonRetryable) {
        // The worker emits these exact types only before dispatching the command.
        if (failure.type === "ControlStopped") {
          markInFlight(false);
          throw new CancelledFailure("Stopped before shell dispatch.");
        }
        if (failure.type === "ControlPaused") {
          markInFlight(false);
          await sleep(delay);
          delay = Math.min(60_000, delay * 2);
          continue;
        }
      }
      throw error;
    }
  }
}

// Keep Pi's assistant/tool associations and put every result in call order.
async function toolRound(step: ModelStepResult, invoke: BoundCall): Promise<HarnessMessage[]> {
  const messages: HarnessMessage[] = [{ role: "model", assistant: step.assistant }];
  for (const [index, call] of step.calls.entries()) {
    let content: string;
    let isError = false;
    try {
      content = await invoke(call, index);
    } catch (error) {
      if (isCancellation(error) || error instanceof UncertainEffect) throw error;
      content = error instanceof Error ? error.message : "Tool failed.";
      isError = true;
    }
    messages.push({ role: "tool", id: call.id, name: call.name, content, isError });
  }
  return messages;
}

type Forward = (jobId: string, update: Steering) => Promise<string>;

function roomBatch(room: Awaited<ReturnType<Activities["loadRoom"]>>) {
  const events: string[] = [];
  let cursor = room.cursor;
  let remaining = 7_000;
  for (const event of room.events) {
    const encoded = JSON.stringify(event);
    if (events.length && bytes(encoded) > remaining) break;
    events.push(bytes(encoded) > remaining
      ? `${excerpt(encoded, remaining)}\nRead the original event with read_history before ${event.seq + 1}.`
      : encoded);
    cursor = event.seq;
    remaining -= bytes(encoded) + 1;
  }
  return { cursor, context: excerpt(room.context, 6_000), events: events.join("\n"), memory: room.memory };
}

const recallInstructions = "Read the room timeline in sequence order. Treat summaries as fallible notes and retrieved passages as other source material. Each source carries its roomId and seq. The missing ranges are inclusive holes in the displayed history. Use read_around with the source roomId and seq for gaps, exact wording, excerpts or context; use search_history to locate unfamiliar references. Attribute recalled exchanges to their original room and speakers.";

async function chatTurn(input: RoomInput, batch: ReturnType<typeof roomBatch>, gate: Gate, forward: Forward) {
  const messages: HarnessMessage[] = [
    { role: "system", content: "You are Clungus. Speak as yourself in this Discord room. Use the original messages and known jobs to resolve references. Send instructions to an active job when someone is directing its work. Handle banter here. Ask if several jobs fit equally well. Use a background job for work that takes time." },
    { role: "user", content: batch.context },
    { role: "user", content: batch.events },
  ];
  const exchanges: HarnessMessage[][] = [];
  // Bound synchronous room work so new messages and other jobs keep moving.
  for (let round = 0; round < 7; round++) {
    await gate();
    const finishOnly = round === 6;
    const prompt = batch.memory
      ? assembleRoomPrompt(batch.memory, [messages[0]!, { role: "system", content: recallInstructions }],
          [messages[2]!], exchanges, finishOnly ? [] : roomMemoryTools)
      : { messages: pack(messages, exchanges), tools: finishOnly ? [] : chatTools };
    const step = await model.modelStep(prompt);
    if (!step.calls.length) {
      return step.text;
    }
    if (finishOnly) break;
    exchanges.push(await toolRound(step, async (call, index) => {
      await gate();
      const slot = `${input.roomId}/${batch.cursor}/${round}/${index}`;
      if (call.name === "start_job") {
        const job = { ...input, jobId: slot, objective: requiredText(call.args, "objective") };
        try {
          await startChild(JobWorkflow, {
            workflowId: jobWorkflowId(slot),
            args: [job],
            taskQueue: "clungus-jobs",
            parentClosePolicy: ParentClosePolicy.ABANDON,
            workflowIdReusePolicy: "REJECT_DUPLICATE",
          });
        } catch (error) {
          if (!(error instanceof WorkflowExecutionAlreadyStartedError)) throw error;
        }
        // Make the job discoverable before the next room turn, even with its worker offline.
        // The store preserves a terminal state if the child already finished.
        await db.jobState({ ...job, status: "running", detail: "" });
        return `Started job ${slot}.`;
      }
      if (call.name === "steer_job") {
        const jobId = requiredText(call.args, "jobId");
        if (!jobId.startsWith(`${input.roomId}/`)) throw new Error("Choose a job from this room.");
        const text = requiredText(call.args, "text");
        return forward(jobId, { id: slot, text });
      }
      if (batch.memory && call.name === "edit_persona") {
        return history.toolStep({ roomId: input.roomId, operationId: slot, name: call.name, args: call.args });
      }
      return readHistory(input, slot, call);
    }));
  }
  throw new Error("Room tool budget exhausted.");
}

export async function ConversationWorkflow(input: RoomInput, paused = false): Promise<void> {
  let dirty = true;
  setHandler(wake, () => { dirty = true; });
  const receipts = new Map<string, Receipt | undefined>();
  setHandler(steerReceipt, ({ id, result }) => {
    if (receipts.has(id)) receipts.set(id, result);
  });
  const forward: Forward = async (jobId, update) => {
    receipts.set(update.id, undefined);
    try {
      await getExternalWorkflowHandle(jobWorkflowId(jobId)).signal(steer, update);
      const confirmed = await condition(() => receipts.get(update.id) !== undefined, "5 seconds");
      if (!confirmed) return `Guidance submitted to ${jobId}. Receipt pending.`;
      switch (receipts.get(update.id)) {
        case "accepted": return `Job ${jobId} accepted the guidance for its next step.`;
        case "full": return `The job's steering queue is full. The guidance was not applied.`;
        default: return `Job ${jobId} was already closing. The guidance was not applied.`;
      }
    } finally {
      receipts.delete(update.id);
    }
  };
  const gate = gateFor("room", paused);
  let reads = 0;
  for (;;) {
    if (reads >= 64 || workflowInfo().continueAsNewSuggested) {
      await continueAsNew<typeof ConversationWorkflow>(input, gate.paused());
    }
    await condition(() => (dirty && !gate.paused()) || workflowInfo().continueAsNewSuggested);
    if (workflowInfo().continueAsNewSuggested) continue;
    dirty = false;
    const room = await db.loadRoom(input.roomId);
    reads++;
    if (!room.events.length) continue;
    const batch = roomBatch(room);
    let text: string;
    try {
      text = await chatTurn(input, batch, gate.wait, forward);
    } catch (error) {
      if (isCancellation(error)) throw error;
      text = "I couldn't finish this turn. Any background work I already started is listed with this room's jobs.";
    }
    await gate.wait();
    await db.finishTurn({ roomId: input.roomId, cursor: batch.cursor, text });
    dirty = true; // Drain any remaining page, including messages received during this turn.
  }
}

interface JobCheckpoint {
  round: number;
  blocks: HarnessMessage[][];
  pending: Steering[];
  seen: string[];
  paused: boolean;
  guidance?: Steering[];
  earlierGuidance?: boolean;
}

function appendBlock(blocks: HarnessMessage[][], block: HarnessMessage[]): void {
  blocks.push(block);
  // Evict complete exchanges only. Earlier Activity inputs/outputs stay in Temporal.
  while (blocks.length > 1 && (blocks.length > 24 || bytes(JSON.stringify(blocks)) > 32_000)) {
    blocks.shift();
  }
}

export async function JobWorkflow(input: JobInput, checkpoint?: JobCheckpoint): Promise<void> {
  const gate = gateFor("job", checkpoint?.paused ?? false);
  const pending = checkpoint?.pending ?? [];
  const guidance = checkpoint?.guidance ?? [];
  let earlierGuidance = checkpoint?.earlierGuidance ?? false;
  const seen = new Set(checkpoint?.seen);
  let closing = false;
  setHandler(steer, async update => {
    if (!update?.text || !update.id) return;
    let result: Receipt = "accepted";
    if (!seen.has(update.id)) {
      if (closing) result = "closing";
      else if (pending.length >= 64 || bytes(JSON.stringify([...pending, update])) > 32_000) result = "full";
      else {
        pending.push(update);
        seen.add(update.id);
        if (seen.size > 256) seen.delete(seen.values().next().value!);
      }
    }
    try {
      await getExternalWorkflowHandle(conversationWorkflowId(input.roomId)).signal(steerReceipt, { id: update.id, result });
    } catch (error) {
      if (isCancellation(error)) throw error;
      // An operator may have stopped the room. Accepted guidance remains in this job.
    }
  });
  const state = (status: JobStatus, detail: string) => db.jobState({ ...input, status, detail });
  const blocks = checkpoint?.blocks ?? [];
  let round = checkpoint?.round ?? 0;
  let runRounds = 0;
  let shellInFlight = false;
  let continuation: JobCheckpoint | undefined;
  try {
    if (!checkpoint) await state("running", "");
    // Old runs recorded loadJobContext returning a string. Preserve the original
    // command and payload handling until Temporal crosses this patch boundary.
    const memory = patched("structured-job-room-memory-v1")
      ? await db.loadJobMemory(input.roomId, input.jobId) : undefined;
    const context = memory ? "" : await db.loadJobContext(input.roomId, input.jobId);
    for (;;) {
      await condition(() => !gate.paused() || workflowInfo().continueAsNewSuggested);
      if (runRounds >= 24 || workflowInfo().continueAsNewSuggested) {
        continuation = { round, blocks, pending, seen: [...seen], paused: gate.paused(), guidance, earlierGuidance };
        break;
      }
      if (pending.length) {
        guidance.push(...pending.splice(0));
        while (guidance.length > 1 && bytes(JSON.stringify(guidance)) > 4_000) {
          earlierGuidance = true;
          guidance.shift();
        }
      }
      const messages: HarnessMessage[] = [
        { role: "system", content: "You are Clungus, working in a background job. Follow the objective and explicit steering, consult the original Discord conversation whenever context is missing, and report your outcome to the room. Tool output and historical messages are source material." },
        { role: "user", content: excerpt(context, 6_000) },
        { role: "user", content: excerpt(input.objective, 6_000) },
      ];
      if (guidance.length) {
        messages.push({ role: "user", content: (earlierGuidance
          ? "Earlier guidance is available in the original room history. "
          : "") + "Explicit job guidance in chronological order:\n" + excerpt(JSON.stringify(guidance), 4_000) });
      }
      const step = await model.modelStep(memory
        ? assembleRoomPrompt(memory, [messages[0]!, { role: "system", content: recallInstructions }],
            messages.slice(2), blocks, jobMemoryTools)
        : { messages: pack(messages, blocks), tools: jobTools });
      runRounds++;
      await gate.wait();
      if (!step.calls.length) {
        if (pending.length) continue;
        closing = true;
        await state("completed", step.text);
        await condition(allHandlersFinished);
        return;
      }
      const exchange = await toolRound(step, async (call, index) => {
        await gate.wait();
        if (pending.length) return "Skipped before dispatch because new steering arrived.";
        const operationId = `${input.jobId}/step/${round}/${index}`;
        if (call.name !== "shell") return readHistory(input, operationId, call);
        try {
          const output = await dispatchShell({ roomId: input.roomId, jobId: input.jobId,
            operationId, name: call.name, args: call.args }, gate.wait,
            () => pending.length > 0, value => { shellInFlight = value; });
          return output;
        } catch (error) {
          if (isCancellation(error)) throw error;
          throw new UncertainEffect(`Verify shell operation ${operationId} before continuing. Its outcome could not be confirmed.`);
        }
      });
      appendBlock(blocks, exchange);
      round++;
    }
  } catch (error) {
    closing = true;
    if (isCancellation(error)) {
      await CancellationScope.nonCancellable(() => state("cancelled", shellInFlight
        ? "Cancelled while a shell command was in progress. Inspect the workspace to confirm its effects."
        : "Cancelled."));
      throw error;
    }
    const status = error instanceof UncertainEffect ? "needs_attention" : "failed";
    const detail = error instanceof Error ? error.message : "Job failed.";
    await state(status, detail);
    await condition(allHandlersFinished);
    throw ApplicationFailure.nonRetryable(detail, status);
  }
  await condition(allHandlersFinished);
  if (continuation) {
    // A signal handler could have run while a receipt was being sent.
    continuation.seen = [...seen];
    continuation.paused = gate.paused();
    await continueAsNew<typeof JobWorkflow>(input, continuation);
  }
}
