import type { ModelStepResult } from "./index.js";

type Kind = "chat" | "job";

interface Request {
  work: () => Promise<ModelStepResult>;
  resolve: (result: ModelStepResult) => void;
  reject: (reason: unknown) => void;
  stopListening: () => void;
}

export function createInferenceScheduler(capacity = Number(process.env.CLUNGUS_INFERENCE_SLOTS ?? 2)) {
  if (!Number.isSafeInteger(capacity) || capacity < 1) {
    throw new Error("CLUNGUS_INFERENCE_SLOTS must be a positive integer");
  }
  const queues = { chat: new Set<Request>(), job: new Set<Request>() };
  const maxChatsBeforeJob = 4;
  const maxActiveJobs = Math.max(1, capacity - 1);
  let chatsAheadOfJob = 0;
  let active = 0;
  let activeJobs = 0;

  function drain() {
    while (active < capacity) {
      const jobReady = queues.job.size > 0 && activeJobs < maxActiveJobs;
      const chooseJob = jobReady && (!queues.chat.size || chatsAheadOfJob >= maxChatsBeforeJob);
      const queue = chooseJob ? queues.job : queues.chat;
      const request = queue.values().next().value;
      if (!request) return;
      queue.delete(request);
      request.stopListening();
      chatsAheadOfJob = !chooseJob && queues.job.size > 0 ? chatsAheadOfJob + 1 : 0;
      active++;
      if (chooseJob) activeJobs++;
      void Promise.resolve().then(request.work).then(request.resolve, request.reject).finally(() => {
        active--;
        if (chooseJob) activeJobs--;
        drain();
      });
    }
  }

  return function run(
    kind: Kind,
    signal: AbortSignal,
    work: () => Promise<ModelStepResult>,
  ): Promise<ModelStepResult> {
    return new Promise((resolve, reject) => {
      signal.throwIfAborted();
      const queue = queues[kind];
      const request: Request = {
        work, resolve, reject,
        stopListening: () => signal.removeEventListener("abort", cancel),
      };
      function cancel() {
        queue.delete(request);
        if (kind === "job" && !queue.size) chatsAheadOfJob = 0;
        reject(signal.reason);
      }
      queue.add(request);
      signal.addEventListener("abort", cancel, { once: true });
      drain();
    });
  };
}
