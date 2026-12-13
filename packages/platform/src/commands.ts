import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, statSync } from "node:fs";
import { mkdir, realpath } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { prefixLimit, saveCommandOutput, type OutputArchive } from "./command-output.js";

export interface CommandRequest {
  operationId: string;
  command: string;
  cwd?: string;
}

export interface CommandResult {
  status: "completed" | "failed" | "unknown";
  exitCode: number | null;
  output: string;
  outputArchive?: OutputArchive;
}

const timeoutMs = 5 * 60_000;
const maxOutputBytes = 48 * 1024;

/** Capture the job worker's actual toolchain once when binding its activities. */
export function shellToolGuide(): string {
  const dirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  const extensions = process.platform === "win32" ? (process.env.PATHEXT ?? ".EXE;.CMD").split(";") : [""];
  const tools = ["node", "python3", "perl", "rg", "grep", "sed", "awk", "jq", "git", "curl", "pnpm", "xmllint"];
  const available = tools.filter(tool => dirs.some(dir => extensions.some(ext => {
    const file = path.join(dir, tool + ext);
    try {
      accessSync(file, constants.X_OK);
      return statSync(file).isFile();
    } catch { return false; }
  })));
  if (!available.length) return "";
  const missing = ["python3", "perl", "rg"].filter(tool => !available.includes(tool));
  const preferred = available.includes("node") && !available.includes("python3") ? " Use node for scripts." : "";
  return "Available shell programs include " + available.join(", ") + "." + preferred +
    (missing.length ? " Missing from PATH: " + missing.join(", ") + "." : "");
}

function failed(output: string): CommandResult {
  return { status: "failed", exitCode: null, output };
}

function shellEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of [
    "PATH", "HOME", "LANG", "LC_ALL", "TZ", "TMPDIR", "XDG_RUNTIME_DIR",
    "SystemRoot", "TEMP", "TMP", "USERPROFILE", "TEMPORAL_ADDRESS", "TEMPORAL_NAMESPACE",
  ]) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

type OutputObserver = (tail: Buffer, totalBytes: number) => void;

function execute(command: string, cwd: string, abort?: AbortSignal, observe?: OutputObserver,
  archive?: (prefix:Buffer,total:number) => OutputArchive): Promise<CommandResult> {
  abort?.throwIfAborted();
  const windows = process.platform === "win32";
  const shell = windows ? "pwsh.exe" : "/bin/bash";
  const args = windows ? ["-NoProfile", "-NonInteractive", "-Command", command] : ["--noprofile", "--norc", "-c", command];
  return new Promise((resolve) => {
    const child = spawn(shell, args, {
      cwd, env: shellEnvironment(), stdio: ["ignore", "pipe", "pipe"],
      detached: !windows, windowsHide: true,
    });
    let tail: Buffer = Buffer.alloc(0);
    let prefix: Buffer | undefined;
    let total = 0;
    let spawnError: Error | undefined;
    let timedOut = false;
    function append(chunk: Buffer) {
      if (archive && total+chunk.length>maxOutputBytes && total<prefixLimit) {
        if (!prefix) {
          prefix=Buffer.allocUnsafe(prefixLimit);
          tail.copy(prefix);
        }
        chunk.copy(prefix,total,0,Math.min(chunk.length,prefixLimit-total));
      }
      total += chunk.length;
      tail = Buffer.concat([tail, chunk]).subarray(-maxOutputBytes);
      observe?.(tail,total);
    }
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    child.on("error", (error) => { spawnError = error; });
    function killGroup() {
      if (child.pid) {
        try {
          if (windows) child.kill("SIGKILL");
          else process.kill(-child.pid, "SIGKILL");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") spawnError = error as Error;
        }
      }
      child.stdout.destroy();
      child.stderr.destroy();
    }
    abort?.addEventListener("abort", killGroup, {once:true});
    const timer = setTimeout(() => { timedOut = true; killGroup(); }, timeoutMs);
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      abort?.removeEventListener("abort",killGroup);
      const lines = [];
      if (total > maxOutputBytes) lines.push(`[Showing final ${maxOutputBytes} of ${total} bytes]`);
      if (tail.length) lines.push(tail.toString("utf8"));
      if (spawnError) lines.push(spawnError.message);
      if (abort?.aborted) lines.push("Command cancelled.");
      else if (timedOut) lines.push("Command exceeded its five-minute execution limit.");
      else if (signal) lines.push(`Shell exited on ${signal}.`);
      resolve({
        status: code === 0 && !abort?.aborted && !timedOut && !spawnError ? "completed" : "failed",
        ...(prefix && archive && {outputArchive:archive(prefix.subarray(0,Math.min(total,prefixLimit)),total)}),
        exitCode: code, output: lines.join("\n"),
      });
    });
  });
}

export async function runCommand(request: CommandRequest, signal?: AbortSignal, observe?: OutputObserver): Promise<CommandResult> {
  if (!request || typeof request.operationId !== "string" || !request.operationId.trim() ||
      typeof request.command !== "string" || !request.command.trim() ||
      (request.cwd !== undefined && typeof request.cwd !== "string")) {
    return failed("Supply an operationId, a command and optionally a working directory.");
  }
  const workspace = process.env.CLUNGUS_WORKSPACE;
  const stateDir = process.env.CLUNGUS_STATE_DIR;
  if (process.env.CLUNGUS_ENABLE_SHELL !== "true") return failed("Shell execution is disabled.");
  if (!workspace || !stateDir) return failed("Configure CLUNGUS_WORKSPACE and CLUNGUS_STATE_DIR on the worker.");
  const cwd = path.resolve(workspace, request.cwd ?? ".");
  const fingerprint = createHash("sha256").update(JSON.stringify([cwd, request.command])).digest("hex");

  return withOperationReceipt(stateDir, request.operationId, fingerprint, async db => {
    const [root, directory] = await Promise.all([realpath(workspace), realpath(cwd)]);
    const offset = path.relative(root, directory);
    if (offset === ".." || offset.startsWith(`..${path.sep}`) || path.isAbsolute(offset))
      return failed("The starting directory must be inside CLUNGUS_WORKSPACE.");
    const ref=/\/(step\/\d+\/\d+)$/.exec(request.operationId)?.[1];
    return execute(request.command, directory, signal, observe,
      ref ? (prefix,total)=>saveCommandOutput(db,request.operationId,ref,prefix,total) : undefined);
  });
}

export async function withOperationReceipt(stateDir: string, operationId: string, fingerprint: string,
  perform: (db: DatabaseSync) => CommandResult | Promise<CommandResult>): Promise<CommandResult> {
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path.join(stateDir, "commands.sqlite"));
  try {
    db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS command_operations (
        operation_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, result TEXT
      );
    `);
    // Autocommit the claim before the first effect. Losing a worker after this point
    // can sacrifice a run, but a redelivery cannot repeat its side effects.
    const claim = db.prepare(`
      INSERT INTO command_operations(operation_id, fingerprint) VALUES (?, ?)
      ON CONFLICT(operation_id) DO NOTHING
    `).run(operationId, fingerprint);
    if (claim.changes === 0) {
      const row = db.prepare("SELECT fingerprint, result FROM command_operations WHERE operation_id = ?")
        .get(operationId)!;
      if (row.fingerprint !== fingerprint) return failed("This operationId belongs to a different command or directory.");
      if (typeof row.result === "string") return JSON.parse(row.result) as CommandResult;
      return {
        status: "unknown", exitCode: null,
        output: "Another attempt claimed this operation. It may still be running. Inspect its effects before issuing a new command.",
      };
    }

    let result: CommandResult;
    try {
      result = await perform(db);
    } catch (error) {
      result = failed(error instanceof Error ? error.message : String(error));
    }
    db.prepare("UPDATE command_operations SET result = ? WHERE operation_id = ?")
      .run(JSON.stringify(result), operationId);
    return result;
  } finally {
    db.close();
  }
}
