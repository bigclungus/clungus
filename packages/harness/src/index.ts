import {
  contentText,
  normalizeContext,
  validateToolCall,
  type AssistantMessage,
  type Api,
  type Message,
  type Model,
  type Tool,
} from "@earendil-works/pi-ai";
import { InferenceConfigError, type Backend } from "./backends.js";
import { createInferenceScheduler } from "./inference.js";

export type HarnessMessage =
  | { role: "system" | "user" | "assistant"; content: string }
  | { role: "model"; assistant: AssistantMessage }
  | { role: "tool"; id: string; name: string; content: string; isError?: boolean };

export interface ModelStepInput {
  messages: HarnessMessage[];
  tools: Tool<Record<string, unknown>>[];
}

export interface ModelStepResult {
  text: string;
  calls: { id: string; name: string; args: Record<string, unknown> }[];
  assistant: AssistantMessage;
  route: { endpoint: string; provider: Backend["provider"]; model: string; api: string };
}

export class ModelOutputError extends Error {}

function toPiMessage(message: HarnessMessage, model: Model<Api>): Message {
  switch (message.role) {
    case "model":
      return message.assistant;
    case "tool":
      return {
        role: "toolResult",
        toolCallId: message.id,
        toolName: message.name,
        content: [{ type: "text", text: message.content }],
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

export async function inferOnBackend(backend: Backend, input: ModelStepInput, signal: AbortSignal): Promise<ModelStepResult> {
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
  const context = normalizeContext({
    messages: input.messages.map((message) => toPiMessage(message, model)),
    tools,
  });
  const assistant = await backend.client.streamSimple(model, context, {
    apiKey, maxRetries: 0, transport: "sse", signal,
    maxTokens: backend.provider === "openai-compatible" ? model.maxTokens : Math.min(4096, model.maxTokens),
    fetch: (request, init) => globalThis.fetch(request, { ...init, redirect: "error" }),
  }).result();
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
