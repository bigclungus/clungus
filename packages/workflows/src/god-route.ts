// A Discord message may prefix [god] to use the configured Clungus model
// instead of the live chat model selection. The prefix is not part of the request.
const godPrefix = /^\s*\[god\]\s*/i;

export function hasGodPrefix(content: string): boolean {
  return godPrefix.test(content);
}

export function stripGodPrefix(content: string): string {
  return content.replace(godPrefix, "");
}
