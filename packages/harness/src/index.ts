import {
  contentText,
  isContextOverflow,
  normalizeContext,
  validateToolCall,
  type AssistantMessage,
  type Api,
  type ImageContent,
  type Message,
  type Model,
  type ProviderResponse,
  type StreamOptions,
  type Tool,
} from "@earendil-works/pi-ai";
import type { DiscordImageRef } from "../../core/src/types.js";
import { InferenceConfigError, type Backend } from "./backends.js";
import { createInferenceScheduler } from "./inference.js";
import { estimateTokens, fitRoomPrompt, roomMessagesForInference, RoomPromptBudgetError } from "../../workflows/src/room-memory.js";
import { renderedTokenCount } from "./prompt-tokens.js";
import { providerLimit } from "./provider-limits.js";

export type HarnessMessage =
  | { role: "system" | "user" | "assistant"; content: string }
  | { role: "model"; assistant: AssistantMessage }
  | { role: "tool"; id: string; name: string; content: string; isError?: boolean; image?: DiscordImageRef };

export interface ModelStepInput {
  round?: number;
  kind?: "chat" | "job" | "maintenance";
  messages: HarnessMessage[];
  tools: Tool<Record<string, unknown>>[];
  roomLayout?: { stateIndex: number; pinnedEnd: number };
}

export interface ModelStepResult {
  text: string;
  calls: { id: string; name: string; args: Record<string, unknown> }[];
  assistant: AssistantMessage;
  route: { endpoint: string; provider: Backend["provider"]; model: string; api: string };
}

export class ModelOutputError extends Error {}

async function toPiMessage(message: HarnessMessage, model: Model<Api>,
  loadImage?: (image: DiscordImageRef) => Promise<ImageContent>): Promise<Message> {
  switch (message.role) {
    case "model":
      return message.assistant;
    case "tool":
      if (message.image && (!model.input.includes("image") || !loadImage))
        throw new ModelOutputError("No compatible endpoint or image loader for this attachment.");
      return {
        role: "toolResult",
        toolCallId: message.id,
        toolName: message.name,
        content: [{ type: "text", text: message.content },
          ...(message.image && loadImage ? [await loadImage(message.image)] : [])],
        isError: message.isError ?? false,
        timestamp: 0,
      };
    case "assistant":
      // Archived Discord replies have text but no provider metadata or token counts.
      return {
        role: "assistant",
        api: model.api,
        provider: model.provider,
        model: model.id,
        content: [{ type: "text", text: message.content }],
        usage: {
          input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: 0,
      };
    default:
      return { role: message.role, content: message.content, timestamp: 0 };
  }
}

const directScheduler = createInferenceScheduler();

export function modelStep(input: ModelStepInput, signal = new AbortController().signal): Promise<ModelStepResult> {
  return directScheduler("chat", signal, backend => inferOnBackend(backend, input, signal));
}

export async function inferOnBackend(backend: Backend, input: ModelStepInput, signal: AbortSignal,
  loadImage?: (image: DiscordImageRef) => Promise<ImageContent>): Promise<ModelStepResult> {
  const step = await inferOnce(backend, input, signal, loadImage);
  if (!containsWrittenCall(step)) return step;

  // No calls from the discarded decision have reached the workflow. Preserve its
  // tool receipts and offered tools, including a final round with no action tools.
  const correction: HarnessMessage = {role:"system", content:
    "Your last decision wrote tool protocol into visible text. Decide again using the existing tool receipts. " +
    "Use native tool calls for available actions. If the action is unavailable, answer briefly with its actual status."};
  const layout = input.roomLayout;
  const repaired = await inferOnce(backend, {...input, messages:[correction, ...input.messages],
    ...(layout && {roomLayout:{stateIndex:layout.stateIndex+1, pinnedEnd:layout.pinnedEnd+1}})}, signal, loadImage);
  if (containsWrittenCall(repaired)) throw new ModelOutputError("Model repeated a tool call in visible text");
  return repaired;
}

function containsWrittenCall(step: ModelStepResult): boolean {
  function hasEnvelope(text: string) {
    // A fenced code example can legitimately demonstrate the wire format.
    const prose = text.replace(/^[ \t]*```[^\n]*\n[\s\S]*?^[ \t]*```[ \t]*\r?$/gm, "");
    return /<tool_call>\s*(?:<function\s*=|\{\s*"(?:name|arguments)"\s*:)/i.test(prose);
  }
  return hasEnvelope(step.text) || step.calls.some(({name,args}) =>
    ["reply_to_message","send_update","post_thread_update"].includes(name) &&
    typeof args.text === "string" && hasEnvelope(args.text));
}

async function inferOnce(backend: Backend, input: ModelStepInput, signal: AbortSignal,
  loadImage?: (image: DiscordImageRef) => Promise<ImageContent>): Promise<ModelStepResult> {
  signal.throwIfAborted();
  const model = backend.model;
  const apiKey = backend.apiKeyEnv ? process.env[backend.apiKeyEnv] : "local";
  if (!apiKey) throw new InferenceConfigError(`Missing ${backend.apiKeyEnv} for endpoint ${backend.id}`);
  const tools = input.tools.map((tool) => ({
    ...tool,
    parameters: { type: "object", properties: {}, additionalProperties: false, ...tool.parameters },
  }));
  if (new Set(tools.map((tool) => tool.name)).size !== tools.length) {
    throw new ModelOutputError("Each tool needs a unique name");
  }
  const outputLimit = backend.provider === "openai-compatible" ? model.maxTokens : Math.min(4096, model.maxTokens);
  const maxTokens = input.roomLayout ? Math.min(outputLimit, Math.floor(model.contextWindow / 2)) : outputLimit;
  let window = Math.min(32_768, model.contextWindow);
  let assistant: AssistantMessage;
  for (let attempt = 0; ; attempt++) {
    let packed: ModelStepInput;
    try {
      // Ordinary chat on a small local slot should not prefill the entire
      // window each time. Leave room for explicit history reads and tool results.
      const memoryLimit = input.kind && backend.provider === "openai-compatible" && model.contextWindow <= 16384
        ? Math.min(input.kind === "chat" ? 3200 : 4800, Math.floor(window / 3)) : undefined;
      packed = fitRoomPrompt({ ...input, tools }, { contextWindow: window, maxOutputTokens: maxTokens, memoryLimit });
      // Relays generally do not expose the selected model's tokenizer. Guard
      // small slots against dense IDs, escaped JSON and arbitrary tool output.
      // Start from the selected memory so this pass cannot grow a short chat.
      if (input.roomLayout && backend.provider === "openai-compatible" && !backend.tokenizer && model.contextWindow <= 16384) {
        try {
          packed = fitRoomPrompt(packed, { contextWindow: window, maxOutputTokens: maxTokens, count: text => Buffer.byteLength(text) });
        } catch (error) {
          // Bytes are an upper bound. A long current Discord batch can exceed
          // the byte allowance while easily fitting in tokens. Keep the fitted
          // request and let the provider's actual overflow check arbitrate.
          if (!(error instanceof RoomPromptBudgetError)) throw error;
        }
      }
    } catch (error) {
      throw new ModelOutputError(error instanceof Error ? error.message : "Room prompt could not fit the selected model");
    }
    const hasImages = packed.messages.some(message => message.role === "tool" && message.image);
    const context = normalizeContext({ messages: await Promise.all(roomMessagesForInference(packed).map(message => toPiMessage(message, model, loadImage))), tools });
    let excess = 0;
    let response: ProviderResponse | undefined;
    const options: StreamOptions = {
      apiKey, maxRetries: 0, transport: "sse", signal, ...(input.kind === "maintenance" && {maxTokens}),
      fetch: async (request, init) => {
        const http = await globalThis.fetch(request, { ...init, redirect: "error" });
        // Some adapters return an assistant error before invoking onResponse.
        response = {status:http.status,headers:Object.fromEntries(http.headers.entries())};
        return http;
      },
      onResponse: metadata => { response = metadata; },
      ...(input.roomLayout && !hasImages && backend.tokenizer === "llama.cpp" && {
        onPayload: async (payload: unknown) => {
          const count = await renderedTokenCount(backend, payload, apiKey, signal);
          if (count !== undefined && count + maxTokens + 32 > model.contextWindow) {
            excess = count + maxTokens + 32 - model.contextWindow;
            throw new Error("Rendered room prompt exceeds this backend's context window");
          }
        },
      }),
    };
    // Packing reserves space for a response; the server sets the generation
    // limit. streamSimple would synthesize a limit even when none was requested.
    const stream = backend.client.stream(model, context, options);
    assistant = await stream.result();
    signal.throwIfAborted();
    if (assistant.stopReason === "error" && !assistant.content.some(block => block.type === "toolCall")) {
      const limit = providerLimit(response, assistant.errorMessage ?? "");
      if (limit) throw limit;
      if (backend.provider === "openai-compatible" && (response?.status === 400 || response?.status === 404) &&
          /model.{0,180}(?:not found|does not exist)|model_not_found/i.test(assistant.errorMessage ?? "")) {
        let health = "model list unavailable";
        try {
          const listing = await fetch(model.baseUrl!.replace(/\/+$/, "") + "/models", {
            headers:backend.apiKeyEnv ? {Authorization:`Bearer ${apiKey}`} : {}, redirect:"error",
            signal:AbortSignal.any([signal,AbortSignal.timeout(3000)]),
          });
          if (listing.ok) {
            const models = (await listing.json() as {data?:{id:string}[]}).data;
            if (Array.isArray(models)) health = models.some(m=>m.id===model.id) ? "model listed but generation refused" : "model absent from listing";
          }
        } catch { signal.throwIfAborted(); }
        throw new InferenceConfigError(`Endpoint ${backend.id} rejected model ${model.id} (${health})`);
      }
    }
    const slotOverflow = /request \((\d+) tokens\) exceeds the available context size \((\d+) tokens\)/i.exec(assistant.errorMessage ?? "");
    const rejectedForSize = excess > 0 || (assistant.stopReason === "error" &&
      !assistant.content.some(block => block.type === "toolCall") && (slotOverflow || isContextOverflow(assistant, model.contextWindow)));
    if (!input.roomLayout || !rejectedForSize) break;
    if (attempt > 0) throw new ModelOutputError("Room prompt still exceeds the selected model's context window after repacking");
    // Preserve pinned state and reconstruct a smaller evidence window on the
    // same endpoint. A returned tool call or successful turn is never repeated.
    const estimatedInput = packed.messages.reduce((total, m) =>
      total + 8 + estimateTokens("content" in m ? m.content : JSON.stringify(m.assistant)), 400 + estimateTokens(JSON.stringify(tools)));
    const ratio = slotOverflow ? Math.max(0, (Number(slotOverflow[2]) - maxTokens - 256) / Number(slotOverflow[1])) : 1;
    window = Math.min(window - excess - 128, maxTokens + Math.floor(estimatedInput * Math.min(0.6, ratio * 0.9)));
  }
  signal.throwIfAborted();
  if (assistant.stopReason === "length") throw new ModelOutputError("Model output was truncated");
  if (assistant.stopReason !== "stop" && assistant.stopReason !== "toolUse") {
    throw new Error(assistant.errorMessage || `Model step ended with ${assistant.stopReason}`);
  }

  const calls = assistant.content.filter((block) => block.type === "toolCall").map((call) => {
    try {
      return { id: call.id, name: call.name, args: validateToolCall(tools, call) as Record<string, unknown> };
    } catch {
      throw new ModelOutputError(`Invalid call to tool ${call.name}`);
    }
  });
  const ids = new Set(calls.map((call) => call.id));
  if (ids.has("") || ids.size !== calls.length) {
    throw new ModelOutputError("Each tool call needs a unique ID within its turn");
  }
  const text = contentText(assistant.content);
  if (calls.length === 0 && (assistant.stopReason === "toolUse" || !text.trim())) {
    throw new ModelOutputError("Model step ended without a reply or a tool call");
  }
  return { text, calls, assistant, route: {
    endpoint: backend.id, provider: backend.provider, model: model.id, api: model.api,
  } };
}
