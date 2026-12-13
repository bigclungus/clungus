import type { HarnessMessage } from "../../harness/src/index.js";
import { bytes, excerpt } from "./context.js";

interface Line { seq:number; kind?:string; authorName:string; content:string; sourceId?:string; metadata?:unknown }

// Reading the group conversation is cheap enough to decide before supplying the
// general-purpose tool catalog, archive retrieval and job state to the model.
export function participationTranscript(current:Line[], recent:Line[], references:Line[]=[]): string | undefined {
  if (current.some(row=>row.kind!=="inbound") || new Set(current.map(row=>row.authorName)).size < 2) return;
  // A direct address or immediate follow-up gets the full chat turn immediately.
  if (current.some(row=>/\bclung(?:us)?\b/i.test(row.content)) || recent.at(-1)?.kind==="delivered") return;
  if (current.reduce((n,r)=>n+bytes(r.content),0)>2000) return;
  const conversation = recent.filter(r=>r.kind==="delivered" || r.kind==="inbound").slice(-16);
  const earlier = conversation.slice(-5);
  // A few people may comment before reporting back on something Clungus just offered.
  const lastBotTurn = conversation.findLast(r=>r.kind==="delivered");
  if (lastBotTurn && lastBotTurn.seq < earlier[0]!.seq) earlier.unshift(lastBotTurn);
  const senders = new Map([...references,...recent,...current].filter(r=>r.kind==="inbound" && r.sourceId)
    .map(r=>[r.sourceId,r.authorName]));
  return JSON.stringify({
    earlier:earlier.map(r=>[r.seq,r.kind==="delivered" ? "Clungus (you)" : r.authorName,excerpt(r.content,r.kind==="delivered"?520:260)]),
    botSequences:earlier.filter(r=>r.kind==="delivered").map(r=>r.seq),
    justSaid:current.map(r=>{
      const replyTo = (r.metadata as {replyToId?:string}|null)?.replyToId;
      const recipient = replyTo && senders.get(replyTo);
      return recipient ? [r.seq,r.authorName,r.content,{replyTo:recipient}] : [r.seq,r.authorName,r.content];
    })
  });
}

const mark = {name:"mark_addressee",description:"Identify the outstanding invitation to Clungus after reading the whole exchange.",
  parameters:{type:"object",properties:{
    invitationSeq:{type:"integer",description:"Sequence of an outstanding message for Clungus, including feedback on his own recent work or offer. Zero if none."},
    respondsToSeq:{type:"integer",description:"For a response or feedback, identify the earlier message introducing the work, offer, or question being answered, regardless of speaker. Use 0 for a fresh request."},
  },required:["invitationSeq","respondsToSeq"],additionalProperties:false}};

export function participationChoice(transcript:string) {
  const messages: HarnessMessage[] = [
    {role:"system",content:"Track reply relationships in this Discord transcript. Each row starts [seq, speaker, message], including the earlier rows. First identify the source of the work, offer or question under discussion, and record its seq in respondsToSeq. Feedback belongs to the person who presented the work even if several other people comment. For example, if Lee posts a new calendar and Bea says a date is missing, the target is Lee's earlier post. A fresh invitation or request has respondsToSeq 0. Set invitationSeq to the pending message's seq only if Clungus is the addressee: someone is asking it to act, inviting it into a joke, or responding to its recent work or offer. Use invitationSeq 0 for a human-to-human exchange and when a member already supplied the answer. Only rows in botSequences were spoken by Clungus."},
    {role:"user",content:transcript}
  ];
  return {purpose:"participation" as const,messages,tools:[mark]};
}

interface PriorTurn { pendingSeq:number; priorSeq:number; priorClungusMessage:string }
export function participationDecision(transcript:string, args:Record<string,unknown>):{silent:boolean;priorTurn?:PriorTurn} {
  if (args.invitationSeq===0) return {silent:true};
  const {botSequences,earlier,justSaid} = JSON.parse(transcript) as {
    botSequences?:number[]; earlier:[number,string,string][]; justSaid:[number,string,string][];
  };
  // Older in-flight batches have no botSequences. Their recorded invitation decision stands.
  if (!botSequences || typeof args.respondsToSeq!=="number" || args.respondsToSeq<=0) return {silent:false};
  if (!botSequences.includes(args.respondsToSeq)) return {silent:true};
  const prior = earlier.find(([seq])=>seq===args.respondsToSeq);
  const pending = justSaid.find(([seq])=>seq===args.invitationSeq);
  return prior && pending
    ? {silent:false, priorTurn:{pendingSeq:pending[0],priorSeq:prior[0],priorClungusMessage:prior[2]}}
    : {silent:false};
}

const markWork = {name:"assign_work",description:"Assign each pending message to its appropriate executor.",
  parameters:{type:"object",properties:{assignments:{type:"array",items:{type:"object",properties:{
    seq:{type:"integer"}, executor:{type:"string",enum:["chat","worker"]}
  },required:["seq","executor"],additionalProperties:false}}},required:["assignments"],additionalProperties:false}};

export function backgroundRequests(pending:Line[], recent:Line[], references:Line[], proposals:unknown[]) {
  const compact = (row: Line) => [row.seq,row.authorName,excerpt(row.content,700)];
  const messages: HarnessMessage[] = [
    {role:"system",content:"Classify each pending Discord message using assign_work. Chat writes conversational replies, jokes and opinions. It can read the status, actions and results of its background jobs. A worker handles a requested artifact, external research or changes, and questions that require checking facts outside Discord. When an answer requires inspecting files, deployed builds, a website or a machine, choose worker. Read the conversation to resolve confirmations. Examples: 'write my imaginary epitaph' => chat writes it. 'what is the current job doing?' => chat has its history. 'which version is actually installed?' => worker checks the machine. 'can you fix the index?' => worker. 'yes' after an offer to tell a joke => chat. A proposed job can itself be unnecessary: if its objective is just to compose what the bot should say, choose chat. Label every pending seq."},
    {role:"user",content:JSON.stringify({replyContext:references.slice(0,2).map(compact),
      earlier:recent.slice(-5).map(compact),pending:pending.map(compact),proposals})}
  ];
  return {purpose:"background_requests" as const,messages,tools:[markWork]};
}
