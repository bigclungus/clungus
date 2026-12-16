import type { HarnessMessage } from "../../harness/src/index.js";
import { bytes, excerpt } from "./context.js";

interface Line { seq:number; kind?:string; authorName:string; content:string; sourceId?:string; repliesToClungus?:boolean; metadata?:unknown }

function addressedToClungus(row: Line) {
  const metadata = row.metadata as { addressedToClungus?: boolean } | null | undefined;
  return row.repliesToClungus === true || metadata?.addressedToClungus === true;
}

// Reading the group conversation is cheap enough to decide before supplying the
// general-purpose tool catalog, archive retrieval and job state to the model.
export function participationTranscript(current:Line[], recent:Line[], references:Line[]=[]): string | undefined {
  if (current.some(row=>row.kind!=="inbound") || new Set(current.map(row=>row.authorName)).size < 2) return;
  // Only a real Discord reply or direct @mention opens ordinary chat without the gate.
  if (current.some(addressedToClungus)) return;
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
    invitationSeq:{type:"integer",description:"Sequence of an outstanding message that actually invites Clungus to speak or act, including feedback or a follow-up aimed at its recent work or offer. Zero for side conversation, passing mentions, or when no one is waiting on Clungus."},
    respondsToSeq:{type:"integer",description:"For a response or feedback, identify the earlier message introducing the work, offer, or question being answered, regardless of speaker. Use 0 for a fresh request or when there is no source."},
  },required:["invitationSeq","respondsToSeq"],additionalProperties:false}};

export function participationChoice(transcript:string) {
  const messages: HarnessMessage[] = [
    {role:"system",content:"Decide whether Clungus is actually invited into this Discord transcript. Each row starts [seq, speaker, message]; the earlier rows give context and only rows in botSequences were spoken by Clungus. Read the whole exchange because another member may already have answered. Two people talking to each other is not an invitation, even if they mention Clungus in passing, discuss its earlier message, or post immediately after it. A joke Clungus could add to or a topic it knows about is also not an invitation. Set invitationSeq to the pending message's seq only when someone is addressing Clungus directly by name, mention or reply, asking it a direct question, asking it to act, or following up on its recent work or offer with feedback meant for Clungus. Use invitationSeq 0 for a human-to-human exchange and whenever no one is actually waiting on Clungus; when unsure, prefer 0. First identify the source of the work, offer or question under discussion and record its seq in respondsToSeq regardless of speaker: feedback belongs to the person who presented the work even if several other people comment. For example, if Lee posts a new calendar and Bea says a date is missing, the target is Lee's earlier post. A fresh invitation or request has respondsToSeq 0. If two members are only discussing Clungus's work with each other, use the human source or 0 rather than a Clungus message."},
    {role:"user",content:transcript}
  ];
  return {purpose:"participation" as const,messages,tools:[mark]};
}

interface PriorTurn { pendingSeq?:number; priorSeq:number; priorClungusMessage:string }
export function participationDecision(transcript:string, args:Record<string,unknown>):{silent:boolean;priorTurn?:PriorTurn} {
  const {botSequences,earlier,justSaid} = JSON.parse(transcript) as {
    botSequences?:number[]; earlier:[number,string,string][]; justSaid:[number,string,string][];
  };
  // Older in-flight batches have no botSequences. Their recorded invitation decision stands.
  if (!botSequences || typeof args.respondsToSeq!=="number" || args.respondsToSeq<=0)
    return {silent:args.invitationSeq===0};
  if (!botSequences.includes(args.respondsToSeq)) return {silent:true};
  const prior = earlier.find(([seq])=>seq===args.respondsToSeq);
  const pending = justSaid.find(([seq])=>seq===args.invitationSeq);
  return prior
    ? {silent:false, priorTurn:{pendingSeq:pending?.[0],priorSeq:prior[0],priorClungusMessage:prior[2]}}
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
