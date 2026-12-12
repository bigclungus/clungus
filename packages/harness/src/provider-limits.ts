import type { ProviderResponse } from "@earendil-works/pi-ai";

export class InferenceCapacityError extends Error {
  constructor(readonly retryAfterMs?: number, readonly reason: "capacity" | "rate_limit" | "quota" = "capacity") {
    super(reason === "capacity" ? "The inference endpoint has no available generation slot" :
      reason === "quota" ? "The inference provider reported a quota limit" : "The inference provider rate-limited this request");
  }
}

export class InferenceQuotaError extends Error {}

function retryDelay(value: string | null): number | undefined {
  if (!value) return;
  const milliseconds = /^\d+(\.\d+)?$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  if (Number.isFinite(milliseconds)) return Math.max(0, Math.ceil(milliseconds));
}

export function providerLimit(response: ProviderResponse | undefined, message: string) {
  if (!response) return;
  const { status } = response;
  const headers = new Headers(response.headers);
  if (status === 402) return new InferenceQuotaError("The inference provider requires payment");
  if (status !== 429) return;
  const delay = retryDelay(headers.get("retry-after"));
  if (/\binsufficient_quota\b|\bbilling_hard_limit_reached\b|\b(?:credits? exhausted|insufficient credits?|exceeded your current quota)\b/i.test(message)) {
    return new InferenceCapacityError(delay, "quota");
  }
  const capacity = headers.get("x-relaypool-reason") === "capacity" ||
    /\b(?:all available pool members are|router) at capacity; retry shortly\b/i.test(message);
  return new InferenceCapacityError(delay, capacity ? "capacity" : "rate_limit");
}
