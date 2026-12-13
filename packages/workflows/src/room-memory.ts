import type { HarnessMessage, ModelStepInput } from "../../harness/src/index.js";

export interface MemorySource {
  roomId: string;
  seq: number;
  authorName: string;
  content: string;
  createdAt?: string;
  sourceId?: string;
  kind?: string;
  metadata?: unknown;
  reason?: string;
  truncated?: boolean;
}

export interface MemorySummary {
  fromSeq: number;
  throughSeq: number;
  text: string;
}

export interface RoomMemory {
  roomId: string;
  firstSeq: number | null;
  throughSeq: number;
  recent: MemorySource[];
  summaries: MemorySummary[];
  references?: MemorySource[];
  evidence: MemorySource[];
  state: string;
}

// Search older history beyond the same conversational tail sent by default.
export const automaticRecentRows = 12;

function focusRoomMemory(memory:RoomMemory):RoomMemory {
  const recent=memory.recent.slice(-automaticRecentRows);
  const before=recent[0]?.seq ?? memory.throughSeq+1;
  const previous=memory.summaries.findLast(summary=>summary.fromSeq<before);
  const anchors=[...(memory.references??[]),...memory.evidence]
    .filter(row=>row.roomId===memory.roomId).map(row=>row.seq);
  const summaries=memory.summaries.filter(summary=>summary===previous ||
    anchors.some(seq=>seq>=summary.fromSeq && seq<=summary.throughSeq));
  return {...memory,recent,summaries};
}

interface PromptBudget {
  contextWindow: number;
  maxOutputTokens: number;
  systemText?: string;
  count?: (text: string) => number;
  memoryLimit?: number;
}

// The fallback estimates rendered text. The inference adapter can supply tokenizer
// counts or repack against a tighter budget when it measures the real template.
export function estimateTokens(text: string): number {
  let ascii = 0;
  let other = 0;
  for (const char of text) {
    if (char.charCodeAt(0) < 128) ascii++;
    else other += char.length === 2 ? 3 : 1.5;
  }
  return Math.ceil(ascii / 3.4 + other);
}

type Counter = (text: string) => number;
type Range = [number, number];

function gaps(first: number | null, end: number, covered: Range[]): Range[] {
  if (first === null || first > end) return [];
  let next = first;
  const missing: Range[] = [];
  for (const [from, through] of covered.sort((a, b) => a[0] - b[0])) {
    if (through < next || from > end) continue;
    if (from > next) missing.push([next, from - 1]);
    next = Math.max(next, through + 1);
  }
  if (next <= end) missing.push([next, end]);
  return missing;
}

function clip(text: string, allowance: number, count: Counter): string {
  if (count(text) <= allowance) return text;
  const marker = "… [excerpt]";
  let low = 0, high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (count(text.slice(0, mid) + marker) <= allowance) low = mid;
    else high = mid - 1;
  }
  if (low && /[\uD800-\uDBFF]/.test(text[low - 1]!)) low--;
  return text.slice(0, low) + marker;
}

type VisibleMemory = Omit<RoomMemory, "state"> & { missing: Range[] };

// Room state is JSON produced by storage. An arbitrary text cut can leave half a
// job ID and drop every later section, even when short entries would still fit.
const stateSections = ["jobs", "unconfirmedReplies", "observationsWithSourceSequences", "threads"] as const;
type StateSection = typeof stateSections[number];

function fitState(text: string, budget: number, count: Counter): string {
  if (count(text) <= budget) return text;
  let source;
  try { source = JSON.parse(text); } catch { return clip(text, budget, count); }
  if (!source || !Array.isArray(source.jobs)) return clip(text, budget, count);

  const base = { route: source.route, jobId: source.jobId };
  const rows: Record<StateSection, unknown[]> = {jobs:[], unconfirmedReplies:[], observationsWithSourceSequences:[], threads:[]};
  const omitted = Object.fromEntries(stateSections.map(key => [key,
    (source[key]?.length ?? 0) + (source.omitted?.[key] ?? 0)])) as Record<StateSection, number>;
  const encode = () => JSON.stringify({ ...base, ...rows, omitted });
  if (count(encode()) > budget) {
    const minimal = JSON.stringify({ ...base, omitted });
    return count(minimal) <= budget ? minimal : "{}";
  }
  // Give each populated section a first entry before adding a second job.
  const length = Math.max(...stateSections.map(key => source[key]?.length ?? 0));
  for (let i = 0; i < length; i++) {
    for (const key of stateSections) {
      const original = source[key]?.[i];
      if (!original) continue;
      const row = { ...original };
      for (const field of ["objective", "detail", "observation", "quote", "text", "lastMessage"]) {
        if (typeof row[field] === "string") row[field] = clip(row[field], Math.max(32, Math.floor(budget / 8)), count);
      }
      rows[key].push(row);
      omitted[key]--;
      if (count(encode()) > budget) { rows[key].pop(); omitted[key]++; }
    }
  }
  return encode();
}

function selectMemory(memory: RoomMemory, budget: number, count: Counter): VisibleMemory {
  const used = { recent: 0, summaries: 0, evidence: 0 };
  const recent: MemorySource[] = [];
  const summaries: MemorySummary[] = [];
  const references: MemorySource[] = [];
  const evidence: MemorySource[] = [];
  const selected = new Set<string>();
  const key = (row: MemorySource) => `${row.roomId}/${row.seq}`;
  const cost = (item: object) => count(JSON.stringify(item)) + 3;
  function excerptSource(row: MemorySource, allowance: number) {
    const partial = { roomId: row.roomId, seq: row.seq, authorName: row.authorName, kind: row.kind,
      createdAt: row.createdAt, reason: row.reason, content: "", truncated: true };
    let room = allowance - cost(partial) - 16;
    while (room >= 40) {
      partial.content = clip(row.content, room, count);
      if (cost(partial) <= allowance) return partial;
      room = Math.floor(room * 0.7);
    }
    return undefined;
  }
  const tail = [...memory.recent].sort((a, b) => b.seq - a.seq);
  const earlier = [...memory.summaries].sort((a, b) => b.throughSeq - a.throughSeq);
  const links = [
    ...(memory.references ?? []).map(row => ({ row, target: references })),
    ...memory.evidence.map(row => ({ row, target: evidence })),
  ];
  let r = 0, s = 0, e = 0;
  function addTail(cap: number) {
    for (; r < tail.length; r++) {
      let row = tail[r]!;
      if (used.recent + cost(row) > cap) {
        // Even an exceptionally long most-recent row must have a source anchor.
        // Keep the rest of the tail chronological and mark this row as partial.
        if (recent.length || cost(row) <= available) break;
        const partial = excerptSource(row, Math.floor(cap / 2));
        if (!partial) break;
        row = partial;
      }
      recent.push(row);
      selected.add(key(row));
      used.recent += cost(row);
    }
  }
  function addSummaries(cap: number) {
    const oldest = recent.at(-1)?.seq ?? memory.throughSeq + 1;
    for (; s < earlier.length; s++) {
      const summary = earlier[s]!;
      if (summary.fromSeq >= oldest) continue;
      const n = cost(summary);
      if (used.summaries + n > cap) break;
      summaries.push(summary);
      used.summaries += n;
    }
  }
  function addEvidence(cap: number) {
    for (; e < links.length; e++) {
      const { row, target } = links[e]!;
      if (selected.has(key(row))) continue;
      let item = row;
      if (used.evidence + cost(row) > cap) {
        if (cap - used.evidence < 100) break;
        const partial = excerptSource(row, Math.min(800, cap - used.evidence));
        if (!partial) continue;
        item = partial;
      }
      target.push(item);
      selected.add(key(row));
      used.evidence += cost(item);
    }
  }
  // After the state allowance, split remaining space roughly 12:4:3.
  // Allow an unused share to extend the raw tail before older material is omitted.
  const available = Math.max(0, budget - 150);
  addTail(available * 12 / 19);
  addSummaries(available * 4 / 19);
  addEvidence(available * 3 / 19);
  addTail(available - used.summaries - used.evidence);
  addSummaries(available - used.recent - used.evidence);
  addEvidence(available - used.recent - used.summaries);
  const tailKeys = new Set(recent.map(key));
  const raw = recent.reverse();
  const before = raw[0]?.seq ?? memory.throughSeq + 1;
  const earlierVisible = summaries.filter(row => row.fromSeq < before).reverse();
  const linked = (rows: MemorySource[]) => rows.filter(row => !tailKeys.has(key(row)));
  const refs = linked(references), matches = linked(evidence);
  return {
    roomId: memory.roomId, firstSeq: memory.firstSeq, throughSeq: memory.throughSeq,
    missing: gaps(memory.firstSeq, memory.throughSeq, [
      ...[...raw, ...refs, ...matches].filter(row => row.roomId === memory.roomId && !row.truncated)
        .map((row): Range => [row.seq, row.seq]),
      ...earlierVisible.map((row): Range => [row.fromSeq, row.throughSeq]),
    ]),
    summaries: earlierVisible, recent: raw,
    references: refs, evidence: matches,
  };
}

function messageCost(message: HarnessMessage, count: Counter) {
  return 8 + count("content" in message ? message.content : JSON.stringify(message.assistant)) +
    (message.role === "tool" && message.image ? 1280 : 0);
}

function groupExchanges(messages: HarnessMessage[]): HarnessMessage[][] {
  const blocks: HarnessMessage[][] = [];
  for (const message of messages) {
    if (!blocks.length || message.role !== "tool") blocks.push([]);
    blocks[blocks.length - 1]!.push(message);
  }
  return blocks;
}

function fitToolResult(message:Extract<HarnessMessage,{role:"tool"}>,budget:number,count:Counter):string {
  if (count(message.content)<=budget) return message.content;
  if (message.name==="shell") {
    try {
      const value=JSON.parse(message.content);
      if (typeof value.output==="string") {
        const {output,...receipt}=value;
        const encode=(text:string)=>JSON.stringify({...receipt,output:text});
        const room=budget-count(encode(""));
        if (room>16) {
          for (let width=Math.floor(room/2);width>16;width=Math.floor(width*0.75)) {
            const fitted=encode(clip(output,width,count)+"\n[…]\n"+Array.from(output).slice(-width).join(""));
            if(count(fitted)<=budget) return fitted;
          }
          return encode("… [output excerpt omitted]");
        }
      }
    } catch { /* An ordinary tool error is plain text. */ }
  }
  return clip(message.content,budget,count);
}

function selectExchanges(blocks: HarnessMessage[][], budget: number, count: Counter): HarnessMessage[] {
  const chosen: HarnessMessage[][] = [];
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i]!;
    const cost = block.reduce((sum, m) => sum + messageCost(m, count), 0);
    if (cost <= budget) {
      chosen.unshift(block);
      budget -= cost;
      continue;
    }
    if (!chosen.length) {
      const calls = block.filter(m => m.role === "tool");
      const head = block[0]!;
      const imageCost = calls.filter(m => m.image).length * 1280;
      const resultRoom = budget - messageCost(head, count) - calls.length * 16 - imageCost;
      if (head.role === "model" && calls.length && resultRoom >= calls.length * 32) {
        chosen.push([head, ...calls.map(m => ({ ...m,
          content: fitToolResult(m, Math.floor(resultRoom / calls.length), count) }))]);
      } else {
        const perCall = Math.max(20, Math.floor((budget - 48) / Math.max(1, calls.length)));
        const text = calls.map(m => clip(`${m.name} (${m.id}): ${m.content}`, perCall, count)).join("\n");
        chosen.push([{ role: "user", content: clip("Tool result excerpts:\n" + text, Math.max(32, budget - 8), count) }]);
      }
    }
    break;
  }
  return chosen.flat();
}

const normal: PromptBudget = { contextWindow: 32_768, maxOutputTokens: 4096 };

// The workflow has not selected an inference backend yet. Retain its source rows
// and exchanges so the activity can fit them to the actual admitted model.
export function prepareRoomPrompt(
  memory: RoomMemory, prefix: HarnessMessage[], pinned: HarnessMessage[], blocks: HarnessMessage[][],
  tools: ModelStepInput["tools"],
): ModelStepInput {
  const {state,...sources}=memory;
  return { messages:[...prefix,{role:"user",content:state},{role:"user",content:JSON.stringify(sources)},...pinned,...blocks.flat()],
    tools,roomLayout:{stateIndex:prefix.length,pinnedEnd:prefix.length+2+pinned.length,unpacked:true} };
}
export class RoomPromptBudgetError extends Error {}

// Schema of the memory message is also its repacking format. The activity history
// stores each selected source once, without an additional copy in layout metadata.
export function assembleRoomPrompt(
  memory: RoomMemory, prefix: HarnessMessage[], pinned: HarnessMessage[], blocks: HarnessMessage[][],
  tools: ModelStepInput["tools"], options: PromptBudget = normal,
): ModelStepInput {
  const count = options.count ?? estimateTokens;
  const contextWindow = options.contextWindow;
  const fixed = [...prefix, ...pinned].reduce((sum, m) => sum + messageCost(m, count), 0)
    + count(JSON.stringify(tools)) + count(options.systemText ?? "") + 400;
  const available = contextWindow - options.maxOutputTokens - fixed;
  if (available < 256) throw new RoomPromptBudgetError("The selected model window cannot hold the current instructions and tools.");
  const exchangeLimit = options.memoryLimit===undefined ? available-256 : Math.floor(available * 0.65);
  const exchanges = selectExchanges(blocks, exchangeLimit, count);
  const memoryAvailable = available - exchanges.reduce((sum, m) => sum + messageCost(m, count), 0);
  const memoryLimit = Math.min(options.memoryLimit ?? memoryAvailable, memoryAvailable);
  const state = fitState(memory.state, Math.floor(memoryLimit * 0.22), count);
  const allowance = Math.max(0, memoryLimit - count(state) - 32);
  let target = allowance;
  let visible = selectMemory(memory, target, count);
  let encoded = JSON.stringify(visible);
  // Individual schema/token estimates can differ from the serialized section.
  while (count(encoded) > allowance && target > 0) {
    target = Math.max(0, Math.min(target - 128, Math.floor(target * 0.8)));
    visible = selectMemory(memory, target, count);
    encoded = JSON.stringify(visible);
  }
  return { messages: [...prefix, { role: "user", content: state }, { role: "user", content: encoded }, ...pinned, ...exchanges],
    tools, roomLayout: { stateIndex: prefix.length, pinnedEnd: prefix.length + 2 + pinned.length } };
}

export function fitRoomPrompt(input: ModelStepInput, options: PromptBudget): ModelStepInput {
  if (!input.roomLayout) return input;
  const count = options.count ?? estimateTokens;
  const cost = input.messages.reduce((sum, m) => sum + messageCost(m, count), 0)
    + count(JSON.stringify(input.tools)) + count(options.systemText ?? "") + 400;
  const { stateIndex, pinnedEnd } = input.roomLayout;
  const state = input.messages[stateIndex], body = input.messages[stateIndex + 1];
  if (state?.role !== "user" || body?.role !== "user") throw new Error("Invalid room prompt layout.");
  if (!input.roomLayout.unpacked && cost <= options.contextWindow - options.maxOutputTokens &&
    (!options.memoryLimit || count(state.content) + count(body.content) <= options.memoryLimit)) return input;
  const memory = JSON.parse(body.content) as VisibleMemory;
  const source={...memory,state:state.content};
  return {...input,...assembleRoomPrompt(input.roomLayout.unpacked ? focusRoomMemory(source) : source, input.messages.slice(0, stateIndex),
    input.messages.slice(stateIndex + 2, pinnedEnd), groupExchanges(input.messages.slice(pinnedEnd)), input.tools, options)};
}

// Keep the durable layout readable for old activity inputs. Only the outbound
// representation changes. The oldest partial block moves to the suffix so a
// sliding cutoff doesn't invalidate every later row. Every selected row is sent.
export function roomMessagesForInference(input: ModelStepInput): HarnessMessage[] {
  if (!input.roomLayout) return input.messages;
  const at = input.roomLayout.stateIndex;
  const state = input.messages[at], body = input.messages[at + 1];
  if (state?.role !== "user" || body?.role !== "user") throw new Error("Invalid room prompt layout.");
  const memory: VisibleMemory = JSON.parse(body.content);
  const oldest = memory.recent[0]?.seq ?? 1;
  const start = oldest === memory.firstSeq ? oldest : 1 + 8 * Math.ceil((oldest - 1) / 8);
  const boundary = memory.recent.findIndex(row => row.seq >= start);
  const split = Math.max(0, boundary);
  const content = JSON.stringify({
    roomId: memory.roomId, recent: memory.recent.slice(split), summaries: memory.summaries,
    earlierRecent: memory.recent.slice(0, split), references: memory.references, evidence: memory.evidence,
    firstSeq: memory.firstSeq, throughSeq: memory.throughSeq, missing: memory.missing,
  });
  const rendered: HarnessMessage[] = [...input.messages.slice(0, at), {role: "user", content}, state, ...input.messages.slice(at + 2)];
  if (input.latestSteeringAtEnd) {
    // Budget the active user direction with pinned messages. Present it after the
    // work that the user is redirecting, even when older tool exchanges are cut.
    const [instruction]=rendered.splice(input.roomLayout.pinnedEnd-1,1);
    if (instruction?.role!=="user") throw new Error("Expected a pinned job steering message");
    rendered.push(instruction);
  }
  return rendered;
}
