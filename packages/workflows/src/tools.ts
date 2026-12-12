function tool(
  name: string,
  description: string,
  properties: Record<string, { type: string }>,
  required: string[] = [],
) {
  return {
    name,
    description,
    parameters: { type: "object", properties, required, additionalProperties: false },
  };
}

const text = { type: "string" };
const history = [
  tool("read_history", "Read original messages in this room. Continue with nextBefore and nextOffset from the last page.", { before: { type: "integer" }, offset: { type: "integer" } }),
  tool("search_history", "Search the original messages in this room.", { query: text }, ["query"]),
];

export const chatTools = [
  ...history,
  tool("start_job", "Run work in the background. Include the objective and relevant constraints.", { objective: text }, ["objective"]),
  tool("steer_job", "Send an explicit change, correction or follow-up to an active job in this room.", { jobId: text, text }, ["jobId", "text"]),
];

export const jobTools = [
  ...history,
  tool("shell", "Run bash in the job workspace. Inspect command output and exit status.", { command: text, cwd: text }, ["command"]),
];

const recall = [
  tool("read_history", "Read original messages. Continue with nextBefore and nextOffset; roomId can identify a permitted source room.", { roomId: text, before: { type: "integer" }, offset: { type: "integer" } }),
  tool("search_history", "Search original messages. Use scope=group to also search permitted sibling conversations and archives.", { query: text, scope: { type: "string" } }, ["query"]),
  tool("read_around", "Read the original exchange around a sequence number, in the current or a permitted source room.", { seq: { type: "integer" }, roomId: text, radius: { type: "integer" } }, ["seq"]),
];

export const roomMemoryTools = [
  ...recall, ...chatTools.slice(history.length),
  tool("edit_persona", "Replace Clungus's shared voice notes. Use the displayed revision and keep the document within 1200 UTF-8 bytes. An empty text clears it.", { expectedRevision: text, text }, ["expectedRevision", "text"]),
];
export const jobMemoryTools = [...recall, ...jobTools.slice(history.length)];
