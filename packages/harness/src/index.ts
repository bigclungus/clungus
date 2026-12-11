import {
  contentText,
  normalizeContext,
  validateToolCall,
  type AssistantMessage,
  type Message,
  type Model,
  type Tool,
} from "@earendil-works/pi-ai";
import { streamSimple } from "@earendil-works/pi-ai/api/openai-completions";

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
}

function localModel(): Model<"openai-completions"> {
  const id = process.env.CLUNGUS_MODEL || "qwen3.8-27b";
  return {
    id,
    name: id,
    api: "openai-completions",
    provider: "clungus-local",
    baseUrl: process.env.CLUNGUS_MODEL_BASE_URL || "http://127.0.0.1:9931/v1",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 32768,
    maxTokens: 4096,
    compat: {
      maxTokensField: "max_tokens",
      supportsStore: false,
      supportsReasoningEffort: false,
      supportsDeveloperRole: false,
    },
  };
}

function toPiMessage(message: HarnessMessage, model: Model<"openai-completions">): Message {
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

export async function modelStep(input: ModelStepInput, signal?: AbortSignal): Promise<ModelStepResult> {
  const model = localModel();
  const tools = input.tools.map((tool) => ({
    ...tool,
    parameters: { type: "object", properties: {}, additionalProperties: false, ...tool.parameters },
  }));
  if (new Set(tools.map((tool) => tool.name)).size !== tools.length) {
    throw new Error("Each tool needs a unique name");
  }
  const context = normalizeContext({
    messages: input.messages.map((message) => toPiMessage(message, model)),
    tools,
  });
  // The OpenAI client requires a nonempty key even for a keyless llama.cpp server.
  const assistant = await streamSimple(model, context, {
    apiKey: "local",
    maxRetries: 0,
    ...(signal && { signal }),
  }).result();
  if (assistant.stopReason !== "stop" && assistant.stopReason !== "toolUse") {
    throw new Error(assistant.errorMessage || `Model step ended with ${assistant.stopReason}`);
  }

  const calls = assistant.content.filter((block) => block.type === "toolCall").map((call) => ({
    id: call.id,
    name: call.name,
    args: validateToolCall(tools, call) as Record<string, unknown>,
  }));
  const ids = new Set(calls.map((call) => call.id));
  if (ids.has("") || ids.size !== calls.length) {
    throw new Error("Each tool call needs a unique ID within its turn");
  }
  const text = contentText(assistant.content);
  if (calls.length === 0 && (assistant.stopReason === "toolUse" || !text.trim())) {
    throw new Error("Model step ended without a reply or a tool call");
  }
  return { text, calls, assistant };
}
