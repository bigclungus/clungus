// A Discord message may prefix [god] to use the configured Clungus model
// instead of the live chat model selection. The prefix is not part of the request.
import type { ModelStepInput } from "../../harness/src/index.js";

const godPrefix = /^\s*\[god\]\s*/i;

export function hasGodPrefix(content: string): boolean {
  return godPrefix.test(content);
}

export function stripGodPrefix(content: string): string {
  return content.replace(godPrefix, "");
}

// A [god] turn carries zero context: no persona, memory, room history or tools.
// The model sees only the bare stripped message text.
export function godPrompt(content: string): Pick<ModelStepInput, "messages" | "tools"> {
  return { messages: [{ role: "user", content }], tools: [] };
}
