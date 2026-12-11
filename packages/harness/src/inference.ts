import type { ModelStepResult } from "./index.js";

type Kind = "chat" | "job";

interface Request {
  work: () => Promise<ModelStepResult>;
  resolve: (result: ModelStepResult) => void;
  reject: (reason: unknown) => void;
  stopListening: () => void;
}

export function createInferenceScheduler() {
  const queues = { chat: new Set<Request>(), job: new Set<Request>() };
  const maxChatsBeforeJob = 4;
  let chatsAheadOfJob = 0;
  let busy = false;

  async function drain() {
    if (busy) return;
    busy = true;
    try {
      while (queues.chat.size || queues.job.size) {
        const chooseJob = queues.job.size > 0 && (!queues.chat.size || chatsAheadOfJob >= maxChatsBeforeJob);
        const queue = chooseJob ? queues.job : queues.chat;
        const request = queue.values().next().value!;
        queue.delete(request);
        request.stopListening();
        chatsAheadOfJob = !chooseJob && queues.job.size > 0 ? chatsAheadOfJob + 1 : 0;
        try {
          request.resolve(await request.work());
        } catch (error) {
          request.reject(error);
        }
      }
    } finally {
      busy = false;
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
      void drain();
    });
  };
}
