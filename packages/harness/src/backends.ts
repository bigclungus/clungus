import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createProvider, type Api, type Model, type Provider } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";

export type Kind = "chat" | "job";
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
  relayPool?: string;
}
export interface Pools { chat: Backend[]; job: Backend[]; vision: Backend[] }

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
    compat: { maxTokensField: "max_tokens", supportsStore: false, supportsReasoningEffort: false, supportsDeveloperRole: false },
  };
  const client = createProvider({
    id: providerId, baseUrl, models: [model], api: openAICompletionsApi(),
    auth: { apiKey: { name: id, resolve: async () => ({ auth: {} }) } },
  });
  return { id, provider, model, client, slots, capacityKey: group ?? baseUrl, apiKeyEnv, tokenizer: config.tokenizer };
}

function localBackend(slots?: number): Backend {
  return backend("local", {
    provider: "openai-compatible",
    baseUrl: process.env.CLUNGUS_MODEL_BASE_URL || "https://trashcan-ai.tailbf7da9.ts.net/v1",
    model: process.env.CLUNGUS_MODEL || "qwen3.8-27b",
    slots: slots ?? Number(process.env.CLUNGUS_INFERENCE_SLOTS ?? 2),
  });
}

let lastConfig: { source: string; routing: string; pools: Pools } | undefined;

export function readPools(singleEndpointSlots?: number): Pools {
  const path = process.env.CLUNGUS_INFERENCE_CONFIG;
  if (!path) {
    const local = localBackend(singleEndpointSlots);
    return { chat: [local], job: [local], vision: [] };
  }
  let source: string;
  let routing = "{}";
  let data: unknown;
  let preferences: unknown;
  try {
    source = readFileSync(path, "utf8").replace(/^\uFEFF/, "");
    try { routing = readFileSync(path + ".relay-pools.json", "utf8").replace(/^\uFEFF/, ""); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    if (lastConfig?.source === source && lastConfig.routing === routing) return lastConfig.pools;
    data = JSON.parse(source);
    preferences = JSON.parse(routing);
  } catch {
    throw new InferenceConfigError(`Could not read valid JSON from CLUNGUS_INFERENCE_CONFIG (${path})`);
  }
  const config = object(data, "config", ["endpoints", "pools"]);
  const definitions = object(config.endpoints, "endpoints");
  const relayPools = object(preferences, "relayPools");
  const endpoints = new Map<string, Backend>();
  const capacities = new Map<string, number>();
  const apiRoots = new Map<string, string>();
  for (const [id, value] of Object.entries(definitions)) {
    if (!id.trim() || id.trim() !== id) throw new InferenceConfigError("Invalid endpoint ID");
    const entry = backend(id, value);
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
  lastConfig = { source, routing, pools: resolved };
  return resolved;
}
