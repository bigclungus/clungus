import { InferenceConfigError, readPools, type Backend, type Kind, type Pools } from "./backends.js";
import type { ModelStepResult } from "./index.js";

interface Request {
  signal: AbortSignal;
  work: (backend: Backend, signal: AbortSignal) => Promise<ModelStepResult>;
  resolve: (result: ModelStepResult) => void;
  reject: (reason: unknown) => void;
  stopListening: () => void;
}

type Priority = Kind | "maintenance";
export class MaintenanceDeferred extends Error {}

export function createInferenceScheduler(singleEndpointSlots?: number) {
  const queues = { chat: new Set<Request>(), job: new Set<Request>(), maintenance: new Set<Request>() };
  const maintenance = new Map<AbortController, string>();
  // Physical capacity survives renaming an endpoint or changing its model.
  const active = new Map<string, { total: number; jobs: number }>();
  const lastUsed = new Map<string, number>();
  let sequence = 0;
  let chatsAheadOfJob = 0;
  let reload: ReturnType<typeof setTimeout> | undefined;

  function candidate(kind: Priority, pools: Pools) {
    if (!queues[kind].size) return;
    const pool = kind === "maintenance" ? "job" : kind;
    const chatHosts = new Map(pools.chat.map(b => [b.capacityKey, b.slots]));
    let chatCapacity = 0;
    let chatSlotsWithoutJobs = 0;
    for (const [host, slots] of chatHosts) {
      chatCapacity += slots;
      chatSlotsWithoutJobs += Math.max(0, slots - (active.get(host)?.jobs ?? 0));
    }
    // A shared single slot must serve both kinds. With an alternative job host or
    // multiple chat slots, retain one chat slot across the entire chat pool.
    const reserve = chatCapacity > 1 || pools.job.some(b => !chatHosts.has(b.capacityKey));
    const available = pools[pool].filter(b =>
      (active.get(b.capacityKey)?.total ?? 0) < b.slots
      && (pool !== "job" || !reserve || !chatHosts.has(b.capacityKey) || chatSlotsWithoutJobs > 1));
    const load = (b: Backend) => (active.get(b.capacityKey)?.total ?? 0) / b.slots;
    return available.sort((a, b) => load(a) - load(b) || (lastUsed.get(a.id) ?? 0) - (lastUsed.get(b.id) ?? 0))[0];
  }

  function rejectQueue(queue: Set<Request>, error: unknown) {
    for (const request of queue) {
      request.stopListening();
      request.reject(error);
    }
    queue.clear();
  }

  function drain() {
    clearTimeout(reload);
    while (queues.chat.size || queues.job.size || queues.maintenance.size) {
      let pools: Pools;
      try {
        pools = readPools(singleEndpointSlots);
      } catch (error) {
        rejectQueue(queues.chat, error);
        rejectQueue(queues.job, error);
        rejectQueue(queues.maintenance, error);
        return;
      }
      for (const kind of ["chat", "job"] as const) {
        if (!pools[kind].length) rejectQueue(queues[kind], new InferenceConfigError(`The ${kind} pool is empty`));
      }
      if (!pools.job.length) rejectQueue(queues.maintenance, new InferenceConfigError("The maintenance pool uses the empty job pool"));
      const chat = candidate("chat", pools);
      const job = candidate("job", pools);
      const foreground = job && (!chat || chatsAheadOfJob >= 4) ? "job" : "chat";
      const kind = chat || job ? foreground : "maintenance";
      const backend = kind === "maintenance" ? candidate(kind, pools) : kind === "chat" ? chat : job;
      // On a shared single slot, abort speculative work when a foreground call
      // needs the host. The slot is released only after the provider returns.
      for (const waiting of ["chat", "job"] as const) {
        if (!queues[waiting].size || (waiting === "chat" ? chat : job)) continue;
        const running = [...maintenance].find(([controller, host]) => !controller.signal.aborted &&
          pools[waiting].some(b => b.capacityKey === host));
        running?.[0].abort(new MaintenanceDeferred("Foreground inference needs this endpoint"));
      }
      if (!backend) {
        // A newly added host can release waiting work even when older calls are still running.
        if (process.env.CLUNGUS_INFERENCE_CONFIG && (queues.chat.size || queues.job.size || queues.maintenance.size)) {
          reload = setTimeout(drain, 1000);
        }
        return;
      }
      const queue = queues[kind];
      const request = queue.values().next().value!;
      queue.delete(request);
      request.stopListening();
      chatsAheadOfJob = kind === "chat" && queues.job.size ? chatsAheadOfJob + 1 : 0;
      lastUsed.set(backend.id, ++sequence);
      const usage = active.get(backend.capacityKey) ?? { total: 0, jobs: 0 };
      active.set(backend.capacityKey, usage);
      usage.total++;
      if (kind !== "chat") usage.jobs++;
      const controller = kind === "maintenance" ? new AbortController() : undefined;
      if (controller) maintenance.set(controller, backend.capacityKey);
      const signal = controller ? AbortSignal.any([request.signal, controller.signal]) : request.signal;
      void Promise.resolve().then(async () => {
        signal.throwIfAborted();
        const result = await request.work(backend, signal);
        signal.throwIfAborted();
        return result;
      }).then(request.resolve, error => request.reject(signal.aborted ? signal.reason : error)).finally(() => {
        usage.total--;
        if (kind !== "chat") usage.jobs--;
        if (controller) maintenance.delete(controller);
        if (!usage.total) active.delete(backend.capacityKey);
        drain();
      });
    }
  }

  return function run(kind: Priority, signal: AbortSignal, work: Request["work"]): Promise<ModelStepResult> {
    return new Promise((resolve, reject) => {
      signal.throwIfAborted();
      const queue = queues[kind];
      function cancel() {
        queue.delete(request);
        if (!queues.job.size) chatsAheadOfJob = 0;
        if (!queues.chat.size && !queues.job.size && !queues.maintenance.size) clearTimeout(reload);
        reject(signal.reason);
      }
      const request: Request = { signal, work, resolve, reject, stopListening: () => signal.removeEventListener("abort", cancel) };
      queue.add(request);
      signal.addEventListener("abort", cancel, { once: true });
      drain();
    });
  };
}
