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
