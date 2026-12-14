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
import type { ChatModelSource } from "../../core/src/feedback.js";
import { InferenceConfigError, type Backend, type ReasoningEffort } from "./backends.js";
import { createInferenceScheduler } from "./inference.js";
import { estimateTokens, fitRoomPrompt, roomMessagesForInference } from "../../workflows/src/room-memory.js";
import { renderedTokenCount } from "./prompt-tokens.js";
import { providerLimit } from "./provider-limits.js";
import { reportedContextWindow } from "./context-window.js";

export type HarnessMessage =
  | { role: "system" | "user" | "assistant"; content: string }
  | { role: "model"; assistant: AssistantMessage }
  | { role: "tool"; id: string; name: string; content: string; isError?: boolean; image?: DiscordImageRef };

export interface ModelStepInput {
  latestSteeringAtEnd?: boolean;
  configuredRoute?: boolean;
  purpose?: "participation" | "background_requests" | "terminal_status" | "foreground_handoff" | "background_acknowledgement";
  round?: number;
  kind?: "chat" | "job" | "maintenance";
  reasoningEffort?: ReasoningEffort;
  messages: HarnessMessage[];
  tools: Tool<Record<string, unknown>>[];
  roomLayout?: { stateIndex: number; pinnedEnd: number; unpacked?:boolean };
}

export interface ModelStepResult {
  modelSource?: ChatModelSource;
  servedModel?: string;
  text: string;
  calls: { id: string; name: string; args: Record<string, unknown> }[];
  assistant: AssistantMessage;
  route: { endpoint: string; provider: Backend["provider"]; model: string; api: string; relayPool?: string; reasoningEffort?: ReasoningEffort };
}

export class ModelOutputError extends Error {}
export class VisionRouteError extends ModelOutputError {}

export interface InferenceTiming {
  elapsedMs:number;
  firstDeltaMs?:number;
  stopReason:string;
  reasoningEffort?:ReasoningEffort;
  requestedOutput?:number;
  receivedThinking?:boolean;
  prompt?:{window:number;upstreamWindow?:number;reservedOutput:number;inputToolResults:number;sentToolResults:number;sentDiagnosticNotes:number};
  usage?:{input:number; output:number; cacheRead:number; cacheWrite:number};
}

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
  return directScheduler(input.kind ?? "chat", signal, backend => inferOnBackend(backend, input, signal), false,
    { configuredRoute: input.configuredRoute });
}

export async function inferOnBackend(backend: Backend, input: ModelStepInput, signal: AbortSignal,
  loadImage?: (image: DiscordImageRef) => Promise<ImageContent>, observe?: (request:InferenceTiming)=>void): Promise<ModelStepResult> {
  let request = input;
  for (let attempt = 0; ; attempt++) {
    const step = await inferOnce(backend, request, signal, loadImage, observe);
    if ("validationFeedback" in step) {
      if (attempt) throw new ModelOutputError("Model repeated an invalid tool decision");
      request = {...input,messages:[...input.messages,...step.validationFeedback]};
    } else {
      if (!containsWrittenCall(step)) return step;
      if (attempt) throw new ModelOutputError("Model repeated a tool call in visible text");
      // This round has no native call to pair with a tool result.
      const correction: HarnessMessage = {role:"system", content:
        "Your last decision wrote tool protocol into visible text. Decide again using the existing tool receipts. " +
        "Use native tool calls for available actions. If the action is unavailable, answer briefly with its actual status."};
      const layout = input.roomLayout;
      request = {...input,messages:[correction,...input.messages],
        ...(layout && {roomLayout:{...layout,stateIndex:layout.stateIndex+1,pinnedEnd:layout.pinnedEnd+1}})};
    }
  }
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
  loadImage?: (image: DiscordImageRef) => Promise<ImageContent>, observe?: (request:InferenceTiming)=>void): Promise<ModelStepResult | {validationFeedback: HarnessMessage[]}> {
  signal.throwIfAborted();
  const model = backend.model;
  const kind = input.kind ?? "chat";
  const configuredEffort = kind !== "maintenance" && backend.effort?.model === model.id ? backend.effort[kind] : undefined;
  const level = model.reasoning ? input.reasoningEffort ?? configuredEffort ?? "default" : "default";
  const effort = level === "default" ? {} : { reasoningEffort: level };
  const apiKey = backend.apiKeyEnv ? process.env[backend.apiKeyEnv] : "local";
  if (!apiKey) throw new InferenceConfigError(`Missing ${backend.apiKeyEnv} for endpoint ${backend.id}`);
  const tools = input.tools.map((tool) => ({
    ...tool,
    parameters: { type: "object", properties: {}, additionalProperties: false, ...tool.parameters },
  }));
  if (new Set(tools.map((tool) => tool.name)).size !== tools.length) {
    throw new ModelOutputError("Each tool needs a unique name");
  }
  const classifies = input.purpose === "background_requests" || input.purpose === "terminal_status";
  const classifierTool = classifies && tools.length === 1 && model.api === "openai-completions" ? tools[0] : undefined;
  // Forced tool selection can exclude every upstream OpenRouter provider.
  const toolChoice = classifierTool ? "auto" : "required";
  const outputLimit = backend.provider === "openai-compatible" ? model.maxTokens : Math.min(4096, model.maxTokens);
  const upstreamWindow = kind !== "maintenance" && input.roomLayout ? await reportedContextWindow(backend) : undefined;
  signal.throwIfAborted();
  const selectedWindow = upstreamWindow === undefined ? model.contextWindow : Math.floor(upstreamWindow * 0.75);
  const maxTokens = input.roomLayout ? Math.min(outputLimit, Math.floor(selectedWindow / 2)) : outputLimit;
  let window = selectedWindow;
  let requestedOutput = kind === "maintenance" || backend.explicitOutput ? maxTokens : undefined;
  let repacked = false;
  let assistant: AssistantMessage;
  const provenance: {servedModel?:string} = {};
  for (;;) {
    delete provenance.servedModel;
    let packed: ModelStepInput;
    try {
      packed = fitRoomPrompt({ ...input, tools }, { contextWindow: window, maxOutputTokens: maxTokens });
    } catch (error) {
      throw new ModelOutputError(error instanceof Error ? error.message : "Room prompt could not fit the selected model");
    }
    const hasImages = packed.messages.some(message => message.role === "tool" && message.image);
    const countRendered = input.roomLayout && !hasImages && backend.tokenizer === "llama.cpp";
    const rendered=roomMessagesForInference(packed);
    if (classifierTool) rendered.unshift({ role: "system", content: `Return the result by calling ${classifierTool.name} exactly once.` });
    const context = normalizeContext({ messages: await Promise.all(rendered.map(message => toPiMessage(message, model, loadImage))), tools });
    let excess = 0;
    let response: ProviderResponse | undefined;
    const options: StreamOptions = {
      onProviderStreamEvent: event => {
        const id = (event as {model?:unknown} | null)?.model;
        if (typeof id === "string" && /^[\w./:+-]{1,160}$/.test(id) && id !== "auto" && !id.startsWith("pool:")) provenance.servedModel = id;
      },
      apiKey, maxRetries: 0, transport: "sse", signal, ...effort, ...(requestedOutput !== undefined && {maxTokens:requestedOutput}),
      ...(classifies && {toolChoice}),
      fetch: async (request, init) => {
        const http = await globalThis.fetch(request, { ...init, redirect: "error" });
        // Some adapters return an assistant error before invoking onResponse.
        response = {status:http.status,headers:Object.fromEntries(http.headers.entries())};
        return http;
      },
      onResponse: metadata => { response = metadata; },
      ...((backend.relayPool || countRendered) && {
        onPayload: async (payload: unknown) => {
          const wire = backend.relayPool ? { ...payload as object,
            model: model.id === "auto" ? backend.relayPool : `pool:${backend.relayPool}:${model.id}` } : payload;
          if (countRendered) {
            const count = await renderedTokenCount(backend, wire, apiKey, signal);
            if (count !== undefined && count + maxTokens + 32 > window) {
              excess = count + maxTokens + 32 - window;
              throw new Error("Rendered room prompt exceeds this backend's context window");
            }
          }
          return wire;
        },
      }),
    };
    // Packing reserves space for a response; the server sets the generation
    // limit. streamSimple would synthesize a limit even when none was requested.
    const began = performance.now();
    let firstDeltaMs: number | undefined;
    const stream = backend.client.stream(model, context, options);
    // Drain the SDK's event queue during generation. Only the completed native
    // message goes to Temporal; no prompt or generated text enters timing logs.
    for await (const event of stream) {
      if (firstDeltaMs === undefined && event.type.endsWith("_delta"))
        firstDeltaMs = Math.round(performance.now() - began);
    }
    assistant = await stream.result();
    const {input:inputTokens,output,cacheRead,cacheWrite,totalTokens} = assistant.usage;
    observe?.({elapsedMs:Math.round(performance.now()-began),firstDeltaMs,stopReason:assistant.stopReason,...effort,
      ...(requestedOutput !== undefined && {requestedOutput}),
      receivedThinking:assistant.content.some(block => block.type === "thinking" && !!block.thinking),
      ...(input.roomLayout && {prompt:{window,upstreamWindow,reservedOutput:maxTokens,inputToolResults:input.messages.filter(m=>m.role==="tool").length,
        sentToolResults:rendered.filter(m=>m.role==="tool").length,sentDiagnosticNotes:rendered.filter(m=>
          m.role==="user" && m.content.startsWith("Unresolved diagnostics from this job's tool receipts.")).length}}),
      ...(totalTokens > 0 && {usage:{input:inputTokens,output,cacheRead,cacheWrite}})});
    signal.throwIfAborted();
    // RelayPool's metered routes may default to less output than the prompt
    // reserved. Retry the unchanged decision once before any tools can run.
    if (assistant.stopReason === "length" && backend.relayPool && requestedOutput === undefined && output > 0 && output < maxTokens) {
      requestedOutput = maxTokens;
      continue;
    }
    if (assistant.stopReason === "error" && !assistant.content.some(block => block.type === "toolCall")) {
      const limit = providerLimit(response, assistant.errorMessage ?? "");
      if (limit) throw limit;
      if (hasImages && backend.relayPool && response?.status === 400 &&
        /shared resources accept text content parts only/i.test(assistant.errorMessage ?? "")) {
        throw new VisionRouteError("RelayPool rejected image input on the selected vision route.");
      }
      if (classifies && response && [400, 404, 422].includes(response.status))
        throw new ModelOutputError(`The provider rejected the classification request (HTTP ${response.status})`);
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
      !assistant.content.some(block => block.type === "toolCall") && (slotOverflow || isContextOverflow(assistant, selectedWindow)));
    if (!input.roomLayout || !rejectedForSize) break;
    if (repacked) throw new ModelOutputError("Room prompt still exceeds the selected model's context window after repacking");
    repacked = true;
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

  const native = assistant.content.filter(block => block.type === "toolCall");
  const ids = new Set(native.map(call => call.id));
  if (ids.has("") || ids.size !== native.length) throw new ModelOutputError("Each tool call needs a unique ID within its turn");
  const calls: ModelStepResult["calls"] = [];
  const issues = new Map<string,string>();
  for (const call of native) {
    try {
      calls.push({id:call.id,name:call.name,args:validateToolCall(tools,call) as Record<string,unknown>});
    } catch (error) {
      const message = error instanceof Error ? error.message.split("\n\nReceived arguments:")[0]! : "Invalid tool arguments";
      issues.set(call.id,message.slice(0,700));
    }
  }
  if (issues.size) {
    // Every native ID needs a receipt, including valid siblings. None of these
    // calls has left the inference activity, so retrying the batch is safe.
    const feedback: HarnessMessage[] = [{role:"model",assistant}];
    for (const call of native) feedback.push({role:"tool",id:call.id,name:call.name,isError:true,
      content:(issues.get(call.id) ?? "Another call in the same batch was invalid.") + " No actions in this batch ran. Choose again using the available tools."});
    return {validationFeedback:feedback};
  }
  const text = contentText(assistant.content);
  if (calls.length === 0 && (assistant.stopReason === "toolUse" || !text.trim())) {
    throw new ModelOutputError("Model step ended without a reply or a tool call");
  }
  return { text, calls, assistant, ...provenance, route: {
    endpoint: backend.id, provider: backend.provider, model: model.id, api: model.api,
    ...(backend.relayPool && {relayPool:backend.relayPool}), ...effort,
  } };
}
