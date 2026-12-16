import { InferenceConfigError, localJobBackend, readLivePools, type Backend, type Kind, type LivePools, type LocalInferenceOptions } from "./backends.js";
import { InferenceCapacityError, providerLimit } from "./provider-limits.js";

interface Request {
  signal: AbortSignal;
  images: boolean;
  work: (backend: Backend, signal: AbortSignal) => Promise<void>;
  resolve: () => void;
  reject: (reason: unknown) => void;
  stopListening: () => void;
}

type Priority = Kind | "maintenance";
export class MaintenanceDeferred extends Error {}

export interface LocalInferenceConfig {
  url: string;
  model: string;
  context: number;
  portable: boolean;
  lowEffortContext?: number;
  complete?: (request: {
    reasoning_effort?: 'low';
    messages: { role: "system" | "user"; content: string }[];
    max_tokens: number;
    temperature: number;
  }, signal: AbortSignal) => Promise<unknown>;
}

// The worker owns the route and bearer. Neither is supplied by a workflow or a model.
// Shared RP resources only support standard chat options, without llama.cpp extensions.
function relayCompletion(endpoint: Backend): LocalInferenceConfig["complete"] {
  if (!endpoint.relayPool) return;
  const key = process.env.RELAYPOOL_API_KEY;
  if (!key || !/^[!-~]+$/.test(key)) throw new InferenceConfigError("Set RELAYPOOL_API_KEY for the local router");
  const url = endpoint.model.baseUrl + "/chat/completions";
  const model = `pool:${endpoint.relayPool}:${endpoint.model.id}`;
  const qwen4 = /\bqwen4\b/i.test(endpoint.model.id);
  return async ({ messages, max_tokens, temperature, reasoning_effort }, signal) => {
    const thinking = qwen4 && reasoning_effort === 'low';
    // On Qwen4's llama.cpp template reasoning_effort alone keeps thinking on.
    // A nonempty assistant prefill starts content after the closed thinking block.
    const wire = qwen4 && !thinking
      ? [...messages, { role: "assistant", content: "\n" }] : messages;
    const response = await fetch(url, {
      method: "POST", signal, redirect: "error",
      headers: { "content-type": "application/json", authorization: "Bearer " + key },
      body: JSON.stringify({ model, messages: wire, max_tokens, temperature, stream: false, reasoning_effort: thinking ? "low" : "none" }),
    });
    // Never copy upstream bodies into Temporal failure messages or overlay state.
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      const status = response.status;
      const limit = providerLimit({ status, headers: Object.fromEntries(response.headers.entries()) }, "");
      if (limit instanceof InferenceCapacityError) throw limit;
      const message = "RelayPool Chat Completions HTTP " + status;
      // A cold router may have no peer catalog yet. Never broaden the selection.
      if (status === 404) throw new Error(message + ". Check the named pool, model ID and contributor availability.");
      if (status < 500 && status !== 408) throw new InferenceConfigError(message);
      throw new Error(message);
    }
    try { return await response.json(); }
    catch { signal.throwIfAborted(); throw new Error("RelayPool returned invalid JSON"); }
  };
}

/** Share one instance across the worker's jobs so all use the same slot budget. */
export function createLocalInference(options: LocalInferenceOptions) {
  const endpoint = localJobBackend(options);
  const complete = relayCompletion(endpoint);
  const schedule = scheduler({ chat: [], job: [endpoint], vision: [], maintenance: [] });
  return {
    run<T>(signal: AbortSignal, request: (config: LocalInferenceConfig, signal: AbortSignal) => Promise<T>): Promise<T> {
      return schedule("job", signal, (backend, admitted) => request({
        url: backend.model.baseUrl!,
        model: backend.model.id,
        context: backend.model.contextWindow,
        portable: !!complete,
        ...(complete && { complete }),
        // Separate planner allowance for the shared Qwen4 worker. The actor
        // and compact choices keep the configured context and assistant prefill.
        ...(complete && /\bqwen4\b/i.test(backend.model.id) && { lowEffortContext: 4096 }),
      }, admitted));
    },
  };
}

export function createInferenceScheduler(singleEndpointSlots?: number) {
  return scheduler(undefined, singleEndpointSlots);
}

function scheduler(fixedPools?: LivePools, singleEndpointSlots?: number) {
  const queues = { chat: new Set<Request>(), job: new Set<Request>(), maintenance: new Set<Request>() };
  const running = new Set<{backend: Backend; kind: Priority; controller?: AbortController}>();
  let groups = new Map<string, string>();
  const lastUsed = new Map<string, number>();
  const pressure = new Map<string, { retryAt: number; maintenanceAfter: number; generation: number; reason: InferenceCapacityError["reason"]; foreground?: Kind }>();
  let sequence = 0;
  let reload: ReturnType<typeof setTimeout> | undefined;

  function cooldownKey(backend: Backend, group = backend.capacityKey) {
    return backend.modelSelection ? JSON.stringify([group, backend.model.id]) : group;
  }

  function busyUntil(b: Backend, kind: Priority) {
    const p = pressure.get(cooldownKey(b));
    return p ? (kind === "maintenance" ? Math.max(p.retryAt, p.maintenanceAfter) : p.retryAt) : 0;
  }

  function currentGroup(b: Backend) {
    return groups.get(b.client.baseUrl!) ?? b.capacityKey;
  }

  function noteCapacity(host: string, kind: Priority, error: InferenceCapacityError) {
    const now = Date.now();
    const retryAt = now + Math.max(250, error.retryAfterMs ?? 1000);
    const reclaim = kind !== "maintenance" && error.reason === "capacity";
    const prior = pressure.get(host);
    pressure.set(host, {
      retryAt: Math.max(retryAt, prior?.retryAt ?? 0),
      maintenanceAfter: Math.max(reclaim ? Math.max(now + 150_000, retryAt + 1000) : retryAt, prior?.maintenanceAfter ?? 0),
      generation: ++sequence,
      reason: error.reason,
      foreground: prior?.foreground === "chat" || kind === "chat" ? "chat" : kind === "job" ? "job" : prior?.foreground,
    });
    if (reclaim) {
      // The external pool can have fewer free slots than our local limit.
      for (const {controller, backend} of running) {
        if (controller && (cooldownKey(backend) === host || cooldownKey(backend, currentGroup(backend)) === host) && !controller.signal.aborted) {
          controller.abort(new MaintenanceDeferred("Foreground inference needs capacity on this endpoint"));
          break;
        }
      }
    }
  }

  function candidate(kind: Priority, pools: LivePools, active: Map<string, {total:number; jobs:number}>) {
    if (!queues[kind].size) return;
    const chatHosts = new Map(pools.chat.map(b => [b.capacityKey, b.slots]));
    let chatCapacity = 0;
    let chatSlotsWithoutJobs = 0;
    for (const [host, slots] of chatHosts) {
      chatCapacity += slots;
      chatSlotsWithoutJobs += Math.max(0, slots - (active.get(host)?.jobs ?? 0));
    }
    const load = (b: Backend) => (active.get(b.capacityKey)?.total ?? 0) / b.slots;
    const shared = (b: Backend) => Number(kind !== "chat" && chatHosts.has(b.capacityKey));
    for (const request of queues[kind]) {
      const eligible = members(kind, request, pools);
      // An image job may have only the shared slot, even with an independent
      // text-only job host configured. Reserve spare capacity it can actually use.
      const reserve = chatCapacity > 1 || eligible.some(b => !chatHosts.has(b.capacityKey));
      const backend = eligible.filter(b =>
        busyUntil(b, kind) <= Date.now() &&
        (active.get(b.capacityKey)?.total ?? 0) < b.slots
        && (kind === "chat" || !reserve || !chatHosts.has(b.capacityKey) || chatSlotsWithoutJobs > 1))
        .sort((a, b) => shared(a) - shared(b) || load(a) - load(b) || (lastUsed.get(a.id) ?? 0) - (lastUsed.get(b.id) ?? 0))[0];
      if (backend) return { request, backend };
    }
  }

  function members(kind: Priority, request: Request, pools: LivePools) {
    return request.images ? pools.vision : pools[kind];
  }

  function rejectRequest(kind: Priority, request: Request, error: unknown) {
    queues[kind].delete(request);
    request.stopListening();
    request.reject(error);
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
    for (const [host, p] of pressure) {
      if (Math.max(p.retryAt, p.maintenanceAfter) <= Date.now()) pressure.delete(host);
    }
    while (queues.chat.size || queues.job.size || queues.maintenance.size) {
      let pools: LivePools;
      try {
        pools = fixedPools ?? readLivePools(singleEndpointSlots);
      } catch (error) {
        rejectQueue(queues.chat, error);
        rejectQueue(queues.job, error);
        rejectQueue(queues.maintenance, error);
        return;
      }
      for (const priority of ["chat", "job", "maintenance"] as const) {
        for (const request of queues[priority]) {
          const eligible = members(priority, request, pools);
          if (!eligible.length) {
            rejectRequest(priority, request, new InferenceConfigError(request.images ?
              "No vision backend is configured for images." : `The ${priority} inference pool is empty.`));
            continue;
          }
          const earliest = eligible.reduce((a, b) => busyUntil(a, priority) <= busyUntil(b, priority) ? a : b);
          const wait = busyUntil(earliest, priority) - Date.now();
          if (wait > 0) rejectRequest(priority, request, priority === "maintenance"
            ? new MaintenanceDeferred("Waiting for foreground inference to regain capacity")
            : new InferenceCapacityError(wait, pressure.get(cooldownKey(earliest))!.reason));
        }
      }
      groups = new Map([...pools.chat, ...pools.job, ...pools.vision, ...pools.maintenance].map(b => [b.client.baseUrl!, b.capacityKey]));
      const active = new Map<string, {total:number; jobs:number}>();
      for (const slot of running) {
        // Regrouping or renaming live routes must not create a spare slot.
        for (const key of new Set([slot.backend.capacityKey, currentGroup(slot.backend)])) {
          const usage = active.get(key) ?? {total:0, jobs:0};
          usage.total++;
          if (slot.kind !== "chat") usage.jobs++;
          active.set(key, usage);
        }
      }
      const chat = candidate("chat", pools, active);
      const job = candidate("job", pools, active);
      // Choose runnable chat first. Keep draining so a job on an independent
      // backend can start even while every chat slot is occupied.
      const kind = chat ? "chat" : job ? "job" : "maintenance";
      const selection = kind === "maintenance" ? candidate(kind, pools, active) : kind === "chat" ? chat : job;
      // On a shared single slot, abort speculative work when a foreground call
      // needs the host. The slot is released only after the provider returns.
      for (const waiting of ["chat", "job"] as const) {
        if (!queues[waiting].size || (waiting === "chat" ? chat : job)) continue;
        const victim = [...running].find(slot => slot.controller && !slot.controller.signal.aborted &&
          [...queues[waiting]].some(request => members(waiting, request, pools).some(b =>
            b.capacityKey === slot.backend.capacityKey || b.capacityKey === currentGroup(slot.backend))));
        victim?.controller?.abort(new MaintenanceDeferred("Foreground inference needs this endpoint"));
      }
      if (!selection) {
        // A newly added host can release waiting work even when older calls are still running.
        if (!fixedPools && (pressure.size || process.env.CLUNGUS_INFERENCE_CONFIG) && (queues.chat.size || queues.job.size || queues.maintenance.size)) {
          reload = setTimeout(drain, 1000);
        }
        return;
      }
      const queue = queues[kind];
      const { request, backend } = selection;
      queue.delete(request);
      request.stopListening();
      const admission = ++sequence;
      lastUsed.set(backend.id, admission);
      const controller = kind === "maintenance" ? new AbortController() : undefined;
      const slot = {kind, backend, controller} as const;
      running.add(slot);
      const signal = controller ? AbortSignal.any([request.signal, controller.signal]) : request.signal;
      void Promise.resolve().then(async () => {
        signal.throwIfAborted();
        await request.work(backend, signal);
        signal.throwIfAborted();
        const key = cooldownKey(backend);
        const p = pressure.get(key);
        if (p && admission > p.generation && kind !== "maintenance" && (!p.foreground || kind === "chat" || p.foreground === kind)) {
          pressure.delete(key);
        }
      }).then(request.resolve, error => {
        if (!signal.aborted && error instanceof InferenceCapacityError) noteCapacity(cooldownKey(backend, currentGroup(backend)), kind, error);
        request.reject(signal.aborted ? signal.reason : error);
      }).finally(() => {
        running.delete(slot);
        drain();
      });
    }
  }

  return function run<T>(kind: Priority, signal: AbortSignal, work: (backend: Backend, signal: AbortSignal) => Promise<T>, images = false): Promise<T> {
    return new Promise((resolve, reject) => {
      signal.throwIfAborted();
      const queue = queues[kind];
      function cancel() {
        queue.delete(request);
        if (!queues.chat.size && !queues.job.size && !queues.maintenance.size) clearTimeout(reload);
        reject(signal.reason);
      }
      // Keep each caller's result typed until the post-inference abort check passes.
      let result: T;
      const request: Request = {
        signal, images, reject,
        work: async (backend, admitted) => { result = await work(backend, admitted); },
        resolve: () => resolve(result),
        stopListening: () => signal.removeEventListener("abort", cancel),
      };
      queue.add(request);
      signal.addEventListener("abort", cancel, { once: true });
      drain();
    });
  };
}
