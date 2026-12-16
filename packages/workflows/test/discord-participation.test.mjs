import assert from "node:assert/strict";
import test from "node:test";
import { participationChoice, participationDecision, participationTranscript } from "../../../dist/packages/workflows/src/discord-participation.js";

const inbound = (seq, authorName, content, extra = {}) => ({ seq, kind: "inbound", authorName, content, ...extra });
const burst = (content = "clungus would hate this") => [
  inbound(10, "Ana", content, { sourceId: "m10" }),
  inbound(11, "Bo", "lol yeah", { sourceId: "m11" }),
];

test("naming Clungus in passing or posting after Clungus does not bypass the judge", () => {
  const recent = [
    { seq: 7, kind: "inbound", authorName: "Ana", content: "hey" },
    { seq: 8, kind: "delivered", authorName: "Clungus", content: "i posted the map" },
  ];
  const transcript = participationTranscript(burst(), recent);
  assert.equal(typeof transcript, "string");
  const parsed = JSON.parse(transcript);
  assert.deepEqual(parsed.botSequences, [8]);
  assert.equal(parsed.justSaid.length, 2);
});

test("an actual reply or mention still goes straight to ordinary chat", () => {
  const mention = [
    inbound(10, "Ana", "<@bot> what do you think", { metadata: { addressedToClungus: true } }),
    inbound(11, "Bo", "hm"),
  ];
  assert.equal(participationTranscript(mention, []), undefined);
  const reply = [
    inbound(10, "Ana", "why did you do that", { repliesToClungus: true }),
    inbound(11, "Bo", "hm"),
  ];
  assert.equal(participationTranscript(reply, []), undefined);
});

test("the judge treats side conversation as not an invitation", () => {
  const prompt = participationChoice(JSON.stringify({ botSequences: [], earlier: [], justSaid: [] }));
  const system = prompt.messages.find(message => message.role === "system").content;
  assert.match(system, /two people talking to each other is not an invitation/i);
  assert.match(system, /mention Clungus in passing/i);
  assert.match(system, /prefer 0/i);
  assert.doesNotMatch(system, /fresh joke/i);
});

test("the decision stays silent for side conversation and joins for real address", () => {
  const transcript = JSON.stringify({
    earlier: [[5, "Clungus (you)", "i made a map"]],
    botSequences: [5],
    justSaid: [[10, "Ana", "clungus what do you think"], [11, "Bo", "the map loads"]],
  });
  assert.equal(participationDecision(transcript, { invitationSeq: 0, respondsToSeq: 0 }).silent, true);
  assert.equal(participationDecision(transcript, { invitationSeq: 0, respondsToSeq: 10 }).silent, true);
  assert.equal(participationDecision(transcript, { invitationSeq: 10, respondsToSeq: 0 }).silent, false);
  assert.equal(participationDecision(transcript, { invitationSeq: 11, respondsToSeq: 5 }).silent, false);
});
