import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, fchmodSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readSync,
  realpathSync, renameSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import path from "node:path";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { withOperationReceipt, type CommandResult } from "./commands.js";
import { applyEditsToNormalizedContent, applyReplacementsToOriginal, normalizeToLF, type Edit } from "./pi-edit.js";

const pageSize = 2400;
type FileTool = "read_file" | "edit_file" | "write_file";
interface FileOperation {
  entry: "clungus-file-tool";
  name: FileTool;
  args: Record<string, unknown>;
  operationId: string;
  cancelled: Int32Array;
}

function inside(root: string, file: string) {
  const rel = path.relative(root, file);
  if (rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel))
    throw new Error("Choose a path inside the job workspace.");
  return file;
}

// Resolve the nearest existing ancestor before making any directories. A symlink
// into the workspace is usable and a symlink outside cannot redirect a write.
function workspaceFile(root: string, name: string) {
  let file = inside(root, path.resolve(root, name));
  const missing: string[] = [];
  while (!lstatSync(file, { throwIfNoEntry: false })) {
    missing.unshift(path.basename(file));
    file = path.dirname(file);
  }
  return inside(root, path.join(realpathSync(file), ...missing));
}

function readPage(file: string, offset: unknown): string {
  if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0)
    throw new Error("Use a nonnegative byte offset from the previous read.");
  const stat = statSync(file);
  if (!stat.isFile()) throw new Error("Choose a regular text file.");
  if (offset > stat.size) throw new Error(`Offset exceeds the file size (${stat.size} bytes).`);
  const fd = openSync(file, "r");
  try {
    const data = Buffer.alloc(Math.min(pageSize, stat.size - offset));
    const n = readSync(fd, data, 0, data.length, offset);
    const bytes = data.subarray(0, n);
    if (bytes.includes(0)) throw new Error("This file contains binary data.");
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes, { stream: offset + n < stat.size });
    const end = offset + Buffer.byteLength(text);
    return `Bytes ${offset}–${end} of ${stat.size}` + (end < stat.size ? `; next offset ${end}` : " (end)") + "\n" + text;
  } finally { closeSync(fd); }
}

function replaceFile(file: string, text: string, mode: number | undefined) {
  const parent = path.dirname(file);
  mkdirSync(parent, { recursive: true });
  const temp = path.join(parent, ".clungus-" + randomUUID() + ".tmp");
  const fd = openSync(temp, "wx", mode ?? 0o666);
  try {
    try {
      writeFileSync(fd, text, "utf8");
      if (mode !== undefined) fchmodSync(fd, mode & 0o777);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(temp, file);
    if (process.platform !== "win32") {
      const directory = openSync(parent, "r");
      try { fsyncSync(directory); } finally { closeSync(directory); }
    }
  } finally {
    if (lstatSync(temp, { throwIfNoEntry: false })) unlinkSync(temp);
  }
}

function editContext(body: string, oldText: string): string {
  // Require a unique shared fragment before suggesting a location. Replacing
  // guessed text would be unsafe; the exact matcher still owns every write.
  const fragments = [...new Set(oldText.match(/[\p{L}\p{N}_./:-]{3,}/gu) ?? [])]
    .sort((a, b) => b.length - a.length).slice(0, 12);
  for (const fragment of fragments) {
    const at = body.indexOf(fragment);
    if (at < 0 || body.indexOf(fragment, at + 1) !== -1) continue;
    const start = Math.max(0, at - 160);
    const end = Math.min(body.length, at + Math.min(fragment.length, 120) + 160);
    return "\nOriginal text near the unique fragment " + JSON.stringify(fragment.slice(0, 80)) + ":\n" + body.slice(start, end);
  }
  return "";
}

function editText(file: string, edits: unknown, size: number): {text:string; detail:string} {
  if (!Array.isArray(edits) || !edits.length || !edits.every(e => e && typeof e.oldText === "string" && typeof e.newText === "string"))
    throw new Error("Supply edits as an array of oldText and newText pairs.");
  if (size > 16 * 1024 * 1024) throw new Error("Use a streaming shell edit for files larger than 16 MiB.");
  const data = readFileSync(file);
  if (data.includes(0)) throw new Error("This file contains binary data.");
  const original = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
  const bom = original.startsWith("\uFEFF") ? "\uFEFF" : "";
  const body = original.slice(bom.length);
  try {
    const normalized = normalizeToLF(body);
    const { replacements } = applyEditsToNormalizedContent(normalized, edits as Edit[], file);
    const changes = replacements.slice(0, 3).map(({matchIndex,newText}) => {
      const line = normalized.slice(0, matchIndex).split("\n").length;
      const preview = newText.length <= 160 ? newText : newText.slice(0,160) + "…";
      return "Line " + line + " replacement: " + JSON.stringify(preview);
    });
    const endings = body.includes("\r\n") ? " Original CRLF line endings were retained." : "";
    return {
      text: bom + applyReplacementsToOriginal(body, replacements),
      detail: `${replacements.length} replacement(s) applied.${endings}\n${changes.join("\n")}`,
    };
  } catch (error) {
    if (!(error instanceof Error) || !error.message.startsWith("Could not find")) throw error;
    const index = Number(/Could not find edits\[(\d+)\]/.exec(error.message)?.[1] ?? 0);
    throw new Error(error.message + editContext(body, edits[index].oldText));
  }
}

async function performFileTool({name, args, operationId, cancelled}: FileOperation): Promise<CommandResult> {
  function checkCancellation() {
    if (Atomics.load(cancelled, 0)) throw new Error("File operation cancelled.");
  }
  const ok = (output: string): CommandResult => ({ status: "completed", exitCode: 0, output });
  try {
    checkCancellation();
    const workspace = process.env.CLUNGUS_WORKSPACE, stateDir = process.env.CLUNGUS_STATE_DIR;
    if (process.env.CLUNGUS_ENABLE_SHELL !== "true" || !workspace || !stateDir) throw new Error("Workspace tools are disabled.");
    if (!operationId || !operationId.trim()) throw new Error("Supply an operation ID.");
    if (typeof args.path !== "string" || !args.path.trim()) throw new Error("Supply a workspace file path.");
    const root = realpathSync(workspace), requested = args.path;
    if (name === "read_file") return ok(readPage(workspaceFile(root, requested), args.offset ?? 0));
    const fingerprint = createHash("sha256").update(JSON.stringify([name, root, requested, args.content, args.edits])).digest("hex");
    // Leave ledger errors visible to the activity. A failed receipt write after
    // renaming a file has an uncertain outcome and must not trigger a fresh edit.
    return withOperationReceipt(stateDir, operationId, fingerprint, db => {
      // Serialize file mutations across worker processes. This synchronously
      // held lock spans the read, match and rename so simultaneous edits compose.
      db.exec("BEGIN IMMEDIATE");
      try {
        checkCancellation();
        const file = workspaceFile(root, requested);
        const before = statSync(file, { throwIfNoEntry: false });
        if (before && !before.isFile()) throw new Error("Choose a regular workspace file.");
        if (name === "edit_file" && !before) throw new Error("File does not exist. Use write_file to create it.");
        const change = name === "edit_file" ? editText(file, args.edits, before!.size) : undefined;
        const text = change?.text ?? args.content;
        if (typeof text !== "string") throw new Error("Supply the full file content as a string.");
        checkCancellation();
        replaceFile(file, text, before?.mode);
        db.exec("COMMIT");
        return ok(`${change ? "Edited" : "Wrote"} ${requested} (${Buffer.byteLength(text)} bytes).` +
          (change ? " " + change.detail : ""));
      } catch (error) { db.exec("ROLLBACK"); throw error; }
    });
  } catch (error) {
    return { status: "failed", exitCode: null, output: error instanceof Error ? error.message : String(error) };
  }
}

// File matching, durable renames and SQLite lock contention belong off the
// shared activity event loop. Wait for the thread to close before acknowledging
// cancellation so an in-flight rename cannot follow the terminal job notice.
export async function runFileTool(name: FileTool, args: Record<string, unknown>, operationId: string, signal?: AbortSignal): Promise<CommandResult> {
  signal?.throwIfAborted();
  const cancelled = new Int32Array(new SharedArrayBuffer(4));
  const onAbort = () => Atomics.store(cancelled, 0, 1);
  signal?.addEventListener("abort", onAbort, {once:true});
  try {
    const data: FileOperation = {entry:"clungus-file-tool", name, args, operationId, cancelled};
    const thread = new Worker(new URL(import.meta.url), {workerData:data, execArgv:[]});
    const result = await new Promise<CommandResult>((resolve, reject) => {
      let receipt: CommandResult | undefined;
      thread.once("message", value => {receipt = value;});
      thread.once("error", reject);
      thread.once("exit", code => {
        if (code === 0 && receipt) resolve(receipt);
        else reject(new Error("File worker exited without a receipt. Inspect the file before retrying."));
      });
    });
    signal?.throwIfAborted();
    return result;
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

if (!isMainThread && workerData?.entry === "clungus-file-tool") {
  parentPort!.postMessage(await performFileTool(workerData));
}
