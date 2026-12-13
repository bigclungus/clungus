import type { HarnessMessage } from "../../harness/src/index.js";

// Count UTF-8 bytes conservatively for the local model's byte-level tokenizer.
// Temporal's workflow isolate does not expose all Node text codecs.
export function bytes(text: string): number {
  let total = 0;
  for (const char of text) {
    const point = char.codePointAt(0)!;
    total += point < 128 ? 1 : point < 2048 ? 2 : point < 65536 ? 3 : 4;
  }
  return total;
}

export function excerpt(text: string, limit: number): string {
  if (bytes(text) <= limit) return text;
  let remaining = limit;
  let end = 0;
  for (const char of text) {
    remaining -= bytes(char);
    if (remaining < 0) break;
    end += char.length;
  }
  return text.slice(0, end) + "\n[Excerpt ends here.]";
}

// A completion lookup can leave a draft in the preceding assistant message.
// In the observed failure the final text was exactly two copies of that draft.
export function repeatedNoticeDraft(text: string, exchanges: HarnessMessage[][]): string | undefined {
  const paragraphs = text.trim().split(/\r?\n\r?\n/);
  const draft = paragraphs[0];
  if (paragraphs.length !== 2 || !draft || draft !== paragraphs[1]) return;
  if (draft.length < 80 || /[\r\n`]|^\s*[-*#+>|~]/.test(draft) ||
      !/[.!?]\s+\p{L}/u.test(draft) || !/[.!?]$/.test(draft)) return;

  const prior = exchanges.at(-1);
  if (!prior?.some(m=>m.role === "tool" && !m.isError &&
      (m.name === "job_status" || m.name === "read_job_history"))) return;
  const assistant = prior.find(m=>m.role === "model");
  const prose = assistant?.assistant.content.filter(block=>block.type === "text");
  if (prose?.length === 1 && prose[0]!.text.trim() === draft) return draft;
}

export function pack(base: HarnessMessage[], blocks: HarnessMessage[][]): HarnessMessage[] {
  // Reserve 8k of the 32k window for the answer, tool schemas, shared identity and framing.
  let available = 24_000 - bytes(JSON.stringify(base));
  const recent: HarnessMessage[][] = [];
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i]!;
    const size = bytes(JSON.stringify(block));
    if (size > available) {
      if (!recent.length && available > 1000) {
        // Multiple large tool results can exceed the remaining window in one model step.
        // Preserve an excerpt of each outcome without sending an orphan native tool message.
        const records = block.filter(message => message.role === "tool" || message.role === "user");
        const perResult = Math.floor((available - 300) / Math.max(1, records.length));
        let summary = "Excerpts from the previous step:\n";
        for (const message of records) {
          if (message.role !== "tool" && message.role !== "user") continue;
          const label = message.role === "tool" ? `${message.name} (${message.id})` : "Guidance";
          summary += excerpt(`${label}: ${message.content}`, Math.max(0, perResult - 64)) + "\n";
        }
        recent.unshift([{ role: "user", content: excerpt(summary, available - 128) }]);
      }
      break;
    }
    recent.unshift(block);
    available -= size;
  }
  return [...base, ...recent.flat()];
}
