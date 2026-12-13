import { isFileTool } from "./file-tools.js";

// Project tool receipts into room-visible status. Shell arguments, command
// bodies, stdout, stderr and model reasoning stay out of the chat prompt.
export function actionLabel(name: string, args: Record<string, unknown>): string {
  if (isFileTool(name)) {
    const file = String(args.path ?? "").split(/[\\/]/).at(-1);
    return file && /^[\w.-]{1,64}$/.test(file) ? `${name} (${file})` : name;
  }
  if (name !== "shell") return name;
  const line = String(args.command ?? "").split("\n",1)[0]!.trim()
    .replace(/^cd\s+[\w./~-]+\s*&&\s*/, "");
  const operation = /^(?:temporal (?:schedule|workflow) (?:list|describe|show|create|update|trigger)|clungus-app (?:publish|status|rollback)|git (?:status|diff|log)|systemctl (?:status|is-active)|(?:ls|cat|sed|find|rg|grep|curl|mkdir|cp|node|python3|bash|pnpm|npm|pytest|cargo|journalctl))(?=\s|$)/.exec(line);
  if (!operation) return "shell";
  const file = /(?:^|[\s/])([\w.-]{1,64}\.(?:md|html|css|svg|[cm]?js|tsx?|rs|py|sh))(?=[\s;|&]|$)/i.exec(line.split(/[;&|<>]/,1)[0]!);
  return operation[0] + (file ? " (" + file[1] + ")" : "");
}

export function toolReceipt(label: string, name: string, output: string, failed: boolean): string {
  if (failed) return label + " returned an error";
  if (isFileTool(name)) {
    try {
      const {status} = JSON.parse(output);
      if (status === "completed" || status === "failed") return label + " " + status;
    } catch { /* Pre-dispatch validation or control message. */ }
  }
  if (name === "shell") {
    try {
      const receipt = JSON.parse(output);
      if (Number.isInteger(receipt?.exitCode)) return label + " exited " + receipt.exitCode;
    } catch { /* A control message or validation error is not a shell exit. */ }
    return label + " returned without an exit receipt";
  }
  return label + " returned";
}
