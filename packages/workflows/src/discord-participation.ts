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
  const earlier = recent.filter(r=>r.kind==="delivered" || r.kind==="inbound").slice(-5);
  const senders = new Map([...references,...recent,...current].filter(r=>r.kind==="inbound" && r.sourceId)
    .map(r=>[r.sourceId,r.authorName]));
  return JSON.stringify({
    earlier:earlier.map(r=>[r.kind==="delivered" ? "Clungus (you)" : r.authorName,excerpt(r.content,260)]),
    justSaid:current.map(r=>{
      const replyTo = (r.metadata as {replyToId?:string}|null)?.replyToId;
      const recipient = replyTo && senders.get(replyTo);
      return recipient ? [r.seq,r.authorName,r.content,{replyTo:recipient}] : [r.seq,r.authorName,r.content];
    })
  });
}

const mark = {name:"mark_addressee",description:"Identify the outstanding invitation to Clungus after reading the whole exchange.",
  parameters:{type:"object",properties:{
    invitationSeq:{type:"integer",description:"Sequence of the still-open request to Clungus or invitation to his joke. Zero if none."},
  },required:["invitationSeq"],additionalProperties:false}};

export function participationChoice(transcript:string) {
  const messages: HarnessMessage[] = [
    {role:"system",content:"Label the intended addressee in a Discord transcript. People can have complete conversations without the bot. Each justSaid row is [seq, speaker, message]. Call mark_addressee with 0 when members are answering or chatting with each other. Otherwise give the seq of an outstanding request or invitation aimed at Clungus. Knowing more about a topic does not make Clungus its addressee. Read all the new lines. Examples: Ana asks where the deck is, Bo says on the shelf => 0. Ana asks the bot to publish the scores, Bo tells Ana where the deck is => the publish request's seq. The bot has a running gag and Ana asks for its verdict => Ana's seq."},
    {role:"user",content:transcript}
  ];
  return {purpose:"participation" as const,messages,tools:[mark]};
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
