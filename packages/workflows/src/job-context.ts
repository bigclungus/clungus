import type { HarnessMessage } from "../../harness/src/index.js";
import { bytes } from "./context.js";
import { actionLabel } from "./job-progress.js";

// Receipts in Temporal retain the original activity result. Keep the current
// provider exchange paired and retain both the diagnostic and the command tail.
export function headTail(text:string, limit:number):string {
  if (bytes(text) <= limit) return text;
  const marker = "\n[…]\n";
  const allowance = Math.floor((limit-bytes(marker))/2);
  let start="", end="", left=0, right=0;
  for (const char of text) {
    left += bytes(char);
    if (left>allowance) break;
    start+=char;
  }
  const chars = Array.from(text);
  for (let i=chars.length-1;i>=0;i--) {
    right += bytes(chars[i]!);
    if (right>allowance) break;
    end=chars[i]+end;
  }
  return start+marker+end;
}

function shellReceipt(content:string, limit:number): string {
  try {
    const receipt=JSON.parse(content);
    if (typeof receipt.output==="string")
      return JSON.stringify({status:receipt.status,exitCode:receipt.exitCode,output:headTail(receipt.output,limit),
        ...(receipt.outputArchive && {outputArchive:receipt.outputArchive})});
  } catch { /* A failed activity may have returned a plain-text error. */ }
  return headTail(content,limit);
}

export function boundJobExchange(exchange:HarnessMessage[], step:number, runId:string):HarnessMessage[] {
  return exchange.map(m=>m.role==="tool" && !m.image && bytes(m.content)>4096
    ? {...m,content:(m.name==="shell" ? shellReceipt(m.content,3200) : headTail(m.content,3200)) +
      `\nExcerpt of step ${step}. Read the original with read_job_history in run ${runId}.`}
    : m);
}

export interface JobDigest {
  summary:string;
  evidence:string[];
}

export interface JobObservations {
  reads: {operation:string; result:string; step:number; repeated?:boolean}[];
  counts: Record<string,number>;
  warning?:string;
  warnedAt?:number;
  warnedOperation?:string;
}

export function emptyObservations(): JobObservations {
  return {reads:[],counts:{}};
}

// This classifier only identifies observations eligible for a repeated-read
// warning. Never infer that an arbitrary successful shell command had no effects.
function isReadOnly(command:string, literalEcho=false): boolean {
  const scrubbed=command.trim().replace(/\s+2>(?:&1|\/dev\/null)/g,"");
  if (/[`$<>]/.test(scrubbed)) return false;
  return scrubbed.split(/&&|\|\||[;\n|]/).filter(s=>s.trim()).every(part=>{
    const c=part.trim();
    if (/^cd\s+[\w./-]+$|^echo(?:\s+[-=:]+)?$/.test(c)) return true;
    if (literalEcho && /^echo\s+["']?[\w .:/=-]+["']?$/.test(c)) return true;
    if (/^curl\s/.test(c)) {
      // An ordinary GET/HEAD read. Exclude uploads, output files, config and arbitrary methods.
      return /^curl(?:\s+-[sSILf]+)*\s+https?:\/\/[^\s;&|]+$/.test(c);
    }
    return /^(?:(?:[\w/.-]*\/)?temporal (?:schedule|workflow) (?:list|describe|show)|git (?:status|log)|ls|pwd|cat|grep|rg|which|head|tail|wc|sort|uniq)(?:\s|$)/.test(c);
  });
}

export function observeWork(state:JobObservations, step:number, name:string, args:Record<string,unknown>, result:string,
    reviewMode=false):string|undefined {
  const label=actionLabel(name,args);
  const category=label.split(" (")[0]!;
  state.counts[category]=(state.counts[category]??0)+1;
  const read = name === "shell" && typeof args.command==="string" && isReadOnly(args.command,reviewMode);
  if (!read) {
    // A write, unknown shell command or deliberate wait can change the world.
    if (!["read_job_history","read_history","search_history","read_around","open_attachment","read_file"].includes(name)) {
      state.warning=undefined;
      if (reviewMode) state.reads=[];
    }
    return;
  }
  const operation=JSON.stringify([args.cwd??"",args.command]);
  if (bytes(operation)>1000 || bytes(result)>4000) return;
  try {
    const receipt=JSON.parse(result);
    if (!["completed","failed"].includes(receipt?.status) || typeof receipt.output!=="string") return;
  } catch { return; }
  const index=state.reads.findIndex(r=>r.operation===operation);
  const previous=index<0 ? undefined : state.reads.splice(index,1)[0];
  if (reviewMode && previous && previous.result!==result) {
    state.warning=undefined;
    state.reads=[];
  }
  state.reads.push({operation,result,step,...(reviewMode && previous && previous.step!==step && previous.result===result && {repeated:true})});
  // The job's exact original results are separately retained in its work log.
  while (state.reads.length>64 || bytes(JSON.stringify(state.reads))>64_000) state.reads.shift();
  if (!previous || previous.step===step) return;
  if (previous.result!==result) { state.warning=undefined; return; }
  const repeated=`${label} returned the same result at steps ${previous.step} and ${step}.`;
  if (state.warning) {
    if (operation===state.warnedOperation && step>(state.warnedAt??0)) {
      if (reviewMode) {
        state.warnedAt=step;
        return state.warning+" "+repeated;
      }
      return "Paused after repeated inspections with unchanged results. " + state.warning + " " + repeated +
        " Work is still open. Send guidance to resume.";
    }
    return;
  }
  state.warning=repeated;
  state.warnedAt=step;
  state.warnedOperation=operation;
}

export function isUnchangedJobRead(state:JobObservations,call:{name:string;args:Record<string,unknown>}):boolean {
  const operation=JSON.stringify([call.args.cwd??"",call.args.command]);
  return call.name==="shell" && state.reads.some(read=>read.repeated && read.operation===operation);
}

export function workTally(observations:JobObservations):string {
  return Object.entries(observations.counts).filter(([,n])=>n>1)
    .sort((a,b)=>b[1]-a[1]).slice(0,6).map(([name,n])=>name+" ×"+n).join(", ");
}

// Supply a compact action/receipt pair to the compactor. Never carry hidden
// reasoning, images, or an embedded copy of the log returned by a log lookup.
export function jobEvidence(step:number, exchange:HarnessMessage[]):string {
  const head=exchange[0];
  const calls=head?.role==="model" ? head.assistant.content.filter(c=>c.type==="toolCall") : [];
  const rows=[];
  for (const m of exchange) {
    if (m.role!=="tool") continue;
    const call=calls.find(c=>c.id===m.id);
    const args=call?.arguments;
    const argsText=typeof args?.command==="string" ? args.command : JSON.stringify(args??{});
    const receipt=m.name==="read_job_history" && !m.isError ? "History page read." :
      m.name==="shell" ? shellReceipt(m.content,360) : headTail(m.content,360);
    rows.push(`${m.name} ${headTail(argsText,260)} → ${m.isError?"error: ":""}${receipt}`);
  }
  return `Step ${step}: ${headTail(rows.join("\n"),1200)}`;
}

export function fallbackDigest(digest:JobDigest):string {
  const previous=headTail(digest.summary,1000);
  return [previous,headTail(digest.evidence.join("\n"),2000)].filter(Boolean).join("\n");
}
