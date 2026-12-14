import type { Backend } from "./backends.js";

const catalog = new Map<string, { expiresAt: number; limit: Promise<number | undefined> }>();

async function openRouterLimit(model: string): Promise<number | undefined> {
  const parts = model.split("/");
  if (parts.length !== 2 || !parts.every(part => /^[\w-][\w.:-]*$/.test(part))) return;
  const known = catalog.get(model);
  if (known && known.expiresAt > Date.now()) return known.limit;

  // A RelayPool model listing can expose only IDs. Use the public upstream
  // catalog without sending any request credentials or message content.
  const path = parts.map(encodeURIComponent).join("/");
  const limit = fetch(`https://openrouter.ai/api/v1/models/${path}/endpoints`, {
    redirect: "error", signal: AbortSignal.timeout(3000),
  }).then(async response => {
    if (!response.ok) return;
    const body: { data?: { endpoints?: { context_length?: number }[] } } = await response.json();
    const lengths = body.data?.endpoints?.flatMap(endpoint => {
      const length = endpoint.context_length;
      return typeof length === "number" && Number.isSafeInteger(length) && length > 0 ? [length] : [];
    });
    // OpenRouter can select any provider serving this model.
    return lengths?.length ? Math.min(...lengths) : undefined;
  }).catch(() => undefined);
  const entry = { limit, expiresAt: Date.now() + 10 * 60_000 };
  catalog.set(model, entry);
  if (await limit === undefined) entry.expiresAt = Date.now() + 15_000;
  return limit;
}

export async function reportedContextWindow(backend: Backend): Promise<number | undefined> {
  if (backend.contextCatalog === "openrouter" || backend.provider === "openrouter") {
    const reported = await openRouterLimit(backend.model.id);
    if (reported !== undefined) return reported;
  }
  // Hosted Pi models carry published limits. An arbitrary compatible endpoint
  // may only have a configured fallback, which remains the existing budget.
  return backend.provider === "openai-compatible" ? undefined : backend.model.contextWindow;
}
