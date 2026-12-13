import { DatabaseSync } from "node:sqlite";
import path from "node:path";

export const prefixLimit = 1024 * 1024;
const pageBytes = 2400;
const validRef = /^step\/(?:0|[1-9]\d*)\/(?:0|[1-9]\d*)$/;

export type OutputArchive = {ref:string; retainedBytes:number; totalBytes:number} | {error:string; totalBytes:number};

export function saveCommandOutput(db:DatabaseSync, operationId:string, ref:string, prefix:Buffer, totalBytes:number): OutputArchive {
  try {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(`CREATE TABLE IF NOT EXISTS command_output (
        operation_id TEXT UNIQUE NOT NULL, prefix BLOB NOT NULL, total_bytes INTEGER NOT NULL)`);
      db.prepare("INSERT INTO command_output(operation_id,prefix,total_bytes) VALUES (?,?,?)").run(operationId,prefix,totalBytes);
      db.exec(`DELETE FROM command_output WHERE rowid IN (
        SELECT rowid FROM command_output ORDER BY rowid DESC LIMIT -1 OFFSET 64)`);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    return {ref,retainedBytes:prefix.length,totalBytes};
  } catch {
    // A full disk or busy ledger must not change a confirmed command exit.
    return {error:"Could not retain earlier command output. Only the inline tail is available.",totalBytes};
  }
}

// The caller has resolved jobId against the requesting room or the job itself.
// The model supplies only a job-relative step reference and a raw byte offset.
export function readCommandOutput(jobId:string, ref:unknown, offset:unknown) {
  if (typeof ref!=="string" || !validRef.test(ref) || ref.length>48 ||
      typeof offset!=="number" || !Number.isSafeInteger(offset) || offset<0)
    throw new Error("Use the outputRef from the shell receipt and a nonnegative byte offset.");
  const stateDir=process.env.CLUNGUS_STATE_DIR;
  if (!stateDir) throw new Error("Command output storage is unavailable on this worker.");
  let db:DatabaseSync|undefined;
  try {
    db=new DatabaseSync(path.join(stateDir,"commands.sqlite"),{readOnly:true});
    const row=db.prepare(`SELECT length(prefix) AS retained, total_bytes AS total,
      substr(prefix,?,?) AS chunk FROM command_output WHERE operation_id=?`)
      .get(Math.min(offset,prefixLimit)+1,pageBytes+1,jobId+"/"+ref);
    if (row) {
      const retainedBytes=Number(row.retained), totalBytes=Number(row.total);
      const buf=Buffer.from(row.chunk as Uint8Array);
      let end=Math.min(pageBytes,buf.length);
      // A sequential reader resumes at a code point boundary in UTF-8 text.
      while (end>0 && end<buf.length && (buf[end]! & 0xc0)===0x80) end--;
      if (!end && buf.length) end=Math.min(pageBytes,buf.length); // binary or invalid UTF-8
      return JSON.stringify({outputRef:ref,offset,retainedBytes,totalBytes,fragment:buf.subarray(0,end).toString("utf8"),
        nextOffset:offset+end<retainedBytes ? offset+end : null,
        ...(retainedBytes<totalBytes && {coverage:"Retained the beginning here. The shell receipt contains the final 48 KiB."})});
    }
  } catch (error) {
    if (!(error instanceof Error && /no such table|unable to open database file/i.test(error.message))) throw error;
  } finally { db?.close(); }
  return JSON.stringify({outputRef:ref,unavailable:"No retained output for this step. Check the original shell receipt for its recorded tail."});
}
