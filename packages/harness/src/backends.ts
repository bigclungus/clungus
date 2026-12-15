import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createProvider, type Api, type Model, type Provider } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";

export type Kind = "chat" | "job";
export type ReasoningEffort = "low" | "medium" | "high" | "xhigh";
export class InferenceConfigError extends Error {}
export interface Backend {
  id: string;
  provider: "openai" | "openrouter" | "openai-compatible";
  model: Model<Api>;
  client: Provider;
  slots: number;
  capacityKey: string;
  apiKeyEnv?: string;
  tokenizer?: "llama.cpp";
  contextCatalog?: "openrouter";
  relayPool?: string;
  modelSelection?: boolean;
  explicitOutput?: boolean;
  effort?: { model: string } & Partial<Record<Kind, ReasoningEffort | "default">>;
}
export interface Pools { chat: Backend[]; job: Backend[]; vision: Backend[] }
export interface LivePools extends Pools { maintenance: Backend[] }

const hosted: Record<"openai" | "openrouter", Provider> = {
  openai: openaiProvider(), openrouter: openrouterProvider(),
};

function object(value: unknown, label: string, keys?: string[]): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new InferenceConfigError(`Expected an object for ${label}`);
  }
  if (keys && Object.keys(value).some(key => !keys.includes(key))) {
    throw new InferenceConfigError(`Unknown field in ${label}`);
  }
  return value as Record<string, unknown>;
}

function string(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) throw new InferenceConfigError(`Expected a string for ${label}`);
  return value.trim();
}

function positive(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new InferenceConfigError(`Expected a positive integer for ${label}`);
  }
  return value;
}

function backend(id: string, value: unknown): Backend {
  const config = object(value, id, ["provider", "baseUrl", "model", "slots", "apiKeyEnv", "contextWindow", "maxTokens", "tokenizer", "images", "capacityGroup"]);
  const provider = config.provider;
  const name = string(config.model, `${id}.model`);
  const slots = positive(config.slots, `${id}.slots`);
  const group = config.capacityGroup === undefined ? undefined : "group:" + string(config.capacityGroup, `${id}.capacityGroup`);
  const apiKeyEnv = config.apiKeyEnv === undefined ? undefined : string(config.apiKeyEnv, `${id}.apiKeyEnv`);
  if (apiKeyEnv && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(apiKeyEnv)) {
    throw new InferenceConfigError(`Expected an environment variable name for ${id}.apiKeyEnv`);
  }
  if (provider === "openai" || provider === "openrouter") {
    if (config.baseUrl !== undefined || config.contextWindow !== undefined || config.maxTokens !== undefined || config.tokenizer !== undefined || config.images !== undefined) {
      throw new InferenceConfigError(`${id} uses its provider's registered URL and model limits`);
    }
    const client = hosted[provider];
    const model = client.getModels().find(entry => entry.id === name);
    if (!model) throw new InferenceConfigError(`Unknown ${provider} model ${name} in Pi's installed catalog`);
    return { id, provider, model, client, slots, capacityKey: group ?? client.baseUrl!,
      apiKeyEnv: apiKeyEnv ?? (provider === "openai" ? "OPENAI_API_KEY" : "OPENROUTER_API_KEY") };
  }
  if (provider !== "openai-compatible") throw new InferenceConfigError(`Unknown provider for ${id}`);
  if (config.images !== undefined && typeof config.images !== "boolean")
    throw new InferenceConfigError(`Expected a boolean for ${id}.images`);
  if (config.tokenizer !== undefined && config.tokenizer !== "llama.cpp") throw new InferenceConfigError(`Unknown tokenizer for ${id}`);
  const url = URL.parse(string(config.baseUrl, `${id}.baseUrl`));
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new InferenceConfigError(`Expected an HTTP(S) API root for ${id}.baseUrl`);
  }
  const baseUrl = url.href.replace(/\/+$/, "");
  const providerId = `compatible-${createHash("sha256").update(baseUrl).digest("hex").slice(0, 16)}`;
  const contextWindow = positive(config.contextWindow ?? 32768, `${id}.contextWindow`);
  const maxTokens = positive(config.maxTokens ?? Math.min(4096, contextWindow), `${id}.maxTokens`);
  if (maxTokens > contextWindow) throw new InferenceConfigError(`${id}.maxTokens exceeds contextWindow`);
  const model: Model<"openai-completions"> = {
    id: name, name, provider: providerId, api: "openai-completions", baseUrl,
    reasoning: true, input: config.images ? ["text", "image"] : ["text"], contextWindow, maxTokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    compat: { maxTokensField: "max_tokens", supportsStore: false, supportsReasoningEffort: true, supportsDeveloperRole: false },
  };
  const client = createProvider({
    id: providerId, baseUrl, models: [model], api: openAICompletionsApi(),
    auth: { apiKey: { name: id, resolve: async () => ({ auth: {} }) } },
  });
  return { id, provider, model, client, slots, capacityKey: group ?? baseUrl, apiKeyEnv, tokenizer: config.tokenizer };
}

export interface LocalInferenceOptions {
  url: string;
  model: string;
  context: number;
  slots?: number;
  relayPool?: string;
}

export function localJobBackend(options: LocalInferenceOptions): Backend {
  const config = object(options, "local inference", ["url", "model", "context", "slots", "relayPool"]);
  const endpoint = backend("local-job", {
    provider: "openai-compatible",
    tokenizer: "llama.cpp",
    baseUrl: config.url,
    model: config.model,
    contextWindow: positive(config.context, "context"),
    slots: config.slots === undefined ? 1 : config.slots,
  });
  const url = new URL(endpoint.model.baseUrl!);
  if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || /[?#]/.test(url.href))
    throw new InferenceConfigError("Expected a loopback HTTP(S) API root for local inference");
  if (config.relayPool !== undefined) {
    const pool = string(config.relayPool, "relayPool");
    if (!/^[A-Za-z0-9_-]{1,96}$/.test(pool) || pool === "auto")
      throw new InferenceConfigError("Specify a named RelayPool pool");
    if (!/^[\w./:+-]{1,160}$/.test(endpoint.model.id) || endpoint.model.id === "auto" || endpoint.model.id.startsWith("pool:"))
      throw new InferenceConfigError("Specify an exact RelayPool model ID");
    if (endpoint.model.baseUrl !== url.origin + "/v1")
      throw new InferenceConfigError("Expected a loopback RelayPool /v1 root");
    endpoint.relayPool = pool;
    endpoint.tokenizer = undefined;
  }
  return endpoint;
}

function localBackend(slots?: number): Backend {
  return backend("local", {
    provider: "openai-compatible",
    baseUrl: process.env.CLUNGUS_MODEL_BASE_URL || "https://trashcan-ai.tailbf7da9.ts.net/v1",
    model: process.env.CLUNGUS_MODEL || "qwen3.8-27b",
    slots: slots ?? Number(process.env.CLUNGUS_INFERENCE_SLOTS ?? 2),
  });
}

function optionalSettings(path: string, fallback = "{}"): string {
  try { return readFileSync(path, "utf8").replace(/^\uFEFF/, ""); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return fallback; throw error; }
}

let lastConfig: { source: string; routing: string; reasoning: string; catalogs: string; pools: Pools } | undefined;

export function readPools(singleEndpointSlots?: number): Pools {
  const path = process.env.CLUNGUS_INFERENCE_CONFIG;
  if (!path) {
    const local = localBackend(singleEndpointSlots);
    return { chat: [local], job: [local], vision: [] };
  }
  let source: string;
  let routing = "{}";
  let reasoning: string;
  let catalogs: string;
  let data: unknown;
  let preferences: unknown;
  let reasoningConfig: unknown;
  let catalogsConfig: unknown;
  try {
    source = readFileSync(path, "utf8").replace(/^\uFEFF/, "");
    routing = optionalSettings(path + ".relay-pools.json");
    reasoning = optionalSettings(path + ".reasoning.json");
    catalogs = optionalSettings(path + ".context-catalogs.json");
    if (lastConfig?.source === source && lastConfig.routing === routing && lastConfig.reasoning === reasoning && lastConfig.catalogs === catalogs)
      return lastConfig.pools;
    data = JSON.parse(source);
    preferences = JSON.parse(routing);
    reasoningConfig = JSON.parse(reasoning);
    catalogsConfig = JSON.parse(catalogs);
  } catch {
    throw new InferenceConfigError(`Could not read valid JSON from CLUNGUS_INFERENCE_CONFIG (${path})`);
  }
  const config = object(data, "config", ["endpoints", "pools"]);
  const definitions = object(config.endpoints, "endpoints");
  const relayPools = object(preferences, "relayPools");
  const routeEfforts = object(reasoningConfig, "endpoint reasoning settings");
  const contextCatalogs = object(catalogsConfig, "endpoint context catalogs");
  const endpoints = new Map<string, Backend>();
  const capacities = new Map<string, number>();
  const apiRoots = new Map<string, string>();
  for (const [id, value] of Object.entries(definitions)) {
    if (!id.trim() || id.trim() !== id) throw new InferenceConfigError("Invalid endpoint ID");
    const entry = backend(id, value);
    if (Object.hasOwn(contextCatalogs, id)) {
      if (contextCatalogs[id] !== "openrouter" || entry.provider !== "openai-compatible")
        throw new InferenceConfigError(`Expected an OpenRouter catalog for compatible endpoint ${id}`);
      entry.contextCatalog = "openrouter";
    }
    if (Object.hasOwn(routeEfforts, id)) {
      const overrides = object(routeEfforts[id], "reasoning for " + id, ["model","chat","job"]);
      const selectedModel = string(overrides.model, "reasoning model for " + id);
      entry.effort = { model: selectedModel };
      for (const kind of ["chat","job"] as const) {
        const level = overrides[kind];
        if (level === undefined) continue;
        if (level !== "low" && level !== "medium" && level !== "high" && level !== "xhigh" && level !== "default")
          throw new InferenceConfigError("Unknown " + kind + " reasoning effort for " + entry.model.id);
        entry.effort[kind] = level;
      }
    }
    if (Object.hasOwn(relayPools, id)) {
      const pool = string(relayPools[id], `relayPools.${id}`);
      if (entry.provider !== "openai-compatible" || !/^[A-Za-z0-9_-]{1,96}$/.test(pool))
        throw new InferenceConfigError(`Expected a RelayPool pool name on a compatible endpoint for ${id}`);
      entry.relayPool = pool;
    }
    const apiRoot = entry.client.baseUrl!;
    if (apiRoots.has(apiRoot) && apiRoots.get(apiRoot) !== entry.capacityKey) {
      throw new InferenceConfigError(`Aliases for ${id}'s API root must declare the same capacityGroup`);
    }
    apiRoots.set(apiRoot, entry.capacityKey);
    if (capacities.has(entry.capacityKey) && capacities.get(entry.capacityKey) !== entry.slots) {
      throw new InferenceConfigError(`Aliases for ${id}'s backend must declare the same slot count`);
    }
    capacities.set(entry.capacityKey, entry.slots);
    endpoints.set(id, entry);
  }
  const pools = object(config.pools, "pools", ["chat", "job", "vision"]);
  function members(kind: keyof Pools): Backend[] {
    const ids = pools[kind] ?? (kind === "vision" ? [] : undefined);
    if (!Array.isArray(ids) || new Set(ids).size !== ids.length) throw new InferenceConfigError(`Invalid ${kind} pool`);
    return ids.map(id => {
      const entry = endpoints.get(id);
      if (!entry) throw new InferenceConfigError(`Unknown endpoint in ${kind} pool`);
      if (kind === "vision" && !entry.model.input.includes("image"))
        throw new InferenceConfigError(`Endpoint ${id} in the vision pool must accept images`);
      return entry;
    });
  }
  const resolved = { chat: members("chat"), job: members("job"), vision: members("vision") };
  lastConfig = { source, routing, reasoning, catalogs, pools: resolved };
  return resolved;
}

function selectedModel(path: string, kind: keyof Pools, backends: Backend[], fallbackRelay?: Backend): Backend[] {
  const model = optionalSettings(`${path}.${kind}-model`, "").trim();
  if (!model) return backends;
  const base = backends.length === 1 && backends[0]?.relayPool ? backends[0] : fallbackRelay;
  if (!base?.relayPool || !/^[\w./:+-]{1,160}$/.test(model) || model === "auto" || model.startsWith("pool:")) {
    throw new InferenceConfigError(`The ${kind} model selection requires an exact model ID and one named RelayPool endpoint`);
  }
  const sameModel = base.model.id === model;
  if (sameModel && kind !== "vision") return backends;
  // The exact selector can use any resource serving this model. Keep the
  // configured path for the same model so the usual device preference holds.
  return [{
    ...base,
    model: { ...base.model, id: model, name: model, input: kind === "vision" ? ["text", "image"] : base.model.input },
    ...(!sameModel && { relayPool: "auto", modelSelection: true }),
  }];
}

export function readLivePools(singleEndpointSlots?: number): LivePools {
  const pools = readPools(singleEndpointSlots);
  const path = process.env.CLUNGUS_INFERENCE_CONFIG;
  let limits: Record<string, unknown> = {};
  if (path) {
    try { limits = object(JSON.parse(optionalSettings(path + ".model-limits.json")), "RelayPool model limits"); }
    catch { throw new InferenceConfigError(`Could not read valid RelayPool model limits (${path}.model-limits.json)`); }
  }
  const applyLimits = (backend: Backend): Backend => {
    const id = backend.model.id;
    if (!backend.relayPool || !Object.hasOwn(limits, id)) return backend;
    const entry = object(limits[id], `limits for ${id}`, ["contextWindow", "maxTokens"]);
    const contextWindow = positive(entry.contextWindow, `${id}.contextWindow`);
    const maxTokens = positive(entry.maxTokens, `${id}.maxTokens`);
    if (maxTokens >= contextWindow) throw new InferenceConfigError(`${id}.maxTokens must leave room for model input`);
    return { ...backend, model: { ...backend.model, contextWindow, maxTokens }, explicitOutput: true };
  };
  return {
    chat: (path ? selectedModel(path, "chat", pools.chat) : pools.chat).map(applyLimits),
    job: (path ? selectedModel(path, "job", pools.job) : pools.job).map(applyLimits),
    vision: (path ? selectedModel(path, "vision", pools.vision, pools.chat.length === 1 ? pools.chat[0] : undefined) : pools.vision).map(applyLimits),
    maintenance: pools.job.map(applyLimits),
  };
}
