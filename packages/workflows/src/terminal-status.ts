import type { ModelStepInput } from "../../harness/src/index.js";
import { excerpt } from "./context.js";

interface Job {jobId:string; status:string; objective:string; detail?:string}
interface Line {kind?:string; authorName:string; content:string}
const stopped = (status:string) => status === "failed" || status === "needs_attention";

export function terminalStatusQuery(question:string,state:string,recent:Line[]) {
  // Ordinary messages and rooms with only active work incur no additional inference.
  if (question.length > 400 || !/\b(?:job|task|attempt|run|progress|status|finish(?:ed)?|fail(?:ed)?|stall(?:ed)?|stuck)\b/i.test(question)
    || !/[?]|\b(?:what|why|how|where|did|does|status|progress|update)\b/i.test(question)) return;
  let jobs:Job[];
  try {
    jobs=JSON.parse(state).jobs.filter((j:Job)=>typeof j.jobId==="string" && typeof j.objective==="string" && j.objective);
  } catch { return; }
  if (!jobs.some(j=>stopped(j.status))) return;
  const input:ModelStepInput = {purpose:"terminal_status",messages:[
    {role:"system",content:"Decide whether the speaker wants the recorded status of one particular background job. Select its number, resolving references from the conversation. Use 0 to leave the full chat agent in charge when the person wants an action, a fresh check of an artifact or service, exact commands or output, several things, or a normal conversation. Also choose 0 if the intended job is unclear."},
    {role:"user",content:JSON.stringify({jobs:jobs.map((j,i)=>[i+1,j.status,j.objective]),earlier:recent
      .filter(r=>r.kind==="inbound" || r.kind==="delivered").slice(-4).map(r=>[r.authorName,excerpt(r.content,340)]),question})}
  ],tools:[{name:"select_status_subject",description:"Identify the job whose recorded status answers the question, or zero.",
    parameters:{type:"object",properties:{number:{type:"integer",minimum:0,maximum:jobs.length}},required:["number"],additionalProperties:false}}]};
  return {jobs,input};
}

export function terminalStatusReport(target:Job,receipt:string):string|undefined {
  let record:Job & {recentReceipts?:{summary?:string}[]};
  try {record=JSON.parse(receipt);} catch {return;}
  if (!record || record.jobId!==target.jobId || !stopped(record.status) || !record.objective) return;
  const title=excerpt(record.objective.split(/\n|\s[–—]\s|\.\s/)[0]!,160);
  const reason=record.status==="needs_attention" ? "needs attention" :
    /model output was truncated/i.test(record.detail??"") ? "failed when the model’s output was cut off" : "failed";
  const last=record.recentReceipts?.at(-1);
  const lines=[`“${title}” ${reason}.`];
  if (typeof last?.summary==="string") lines.push(`Last recorded step: ${excerpt(last.summary,200)}.`);
  lines.push("I don’t have a verified final result from that run.");
  return lines.join(" ");
}
