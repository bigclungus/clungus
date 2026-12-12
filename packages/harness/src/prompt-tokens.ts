import type { Backend } from "./backends.js";

// Only explicitly configured llama.cpp servers receive these requests. Keep
// both the prompt and credentials on the same selected backend as inference.
export async function renderedTokenCount(
  backend: Backend, payload: unknown, apiKey: string, parent: AbortSignal,
): Promise<number | undefined> {
  const root = backend.model.baseUrl.replace(/\/v1\/?$/, "");
  const signal = AbortSignal.any([parent, AbortSignal.timeout(1500)]);
  async function post(path: string, body: unknown): Promise<Record<string, unknown>> {
    const response = await fetch(root + path, {
      method: "POST", redirect: "error", signal,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("Tokenizer unavailable");
    }
    return await response.json() as Record<string, unknown>;
  }
  try {
    const template = await post("/apply-template", payload);
    if (typeof template.prompt !== "string") return;
    const result = await post("/tokenize", {
      model: backend.model.id, content: template.prompt, add_special: false, parse_special: true,
    });
    if (Array.isArray(result.tokens) && result.tokens.every(Number.isInteger)) return result.tokens.length;
  } catch {
    parent.throwIfAborted();
  }
}
