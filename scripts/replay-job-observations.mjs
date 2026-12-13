// Read-only replay of archived tool receipts. Never executes the recorded commands.
import { Pool } from "pg";
import { emptyObservations, observeWork, workTally } from "../dist/packages/workflows/src/job-context.js";

if (!process.env.DATABASE_URL || !process.argv[2]) throw Error("Supply DATABASE_URL and one or more job IDs.");
const db=new Pool({connectionString:process.env.DATABASE_URL});
try {
  for (const jobId of process.argv.slice(2)) {
    const {rows}=await db.query("SELECT transcript FROM clungus_job_runs WHERE job_id=$1 ORDER BY started_at",[jobId]);
    const state=emptyObservations();
    let shellCalls=0;
    const wouldPark=[];
    for (const row of rows) {
      const calls=new Map();
      for (const e of JSON.parse(row.transcript).events) {
        if (e.event==="signal steer") {
          state.warning=undefined;
          state.reads=[];
        }
        if (e.event==="scheduled shell") calls.set(e.activityId,e.data);
        if (e.event!=="returned shell") continue;
        const op=calls.get(e.activityId);
        const step=Number(op?.operationId?.match(/\/step\/(\d+)\//)?.[1])+1;
        if (!step || !op?.args) continue;
        shellCalls++;
        const reason=observeWork(state,step,"shell",op.args,e.data);
        if (reason) {
          wouldPark.push({step,reason});
          state.warning=undefined;
        }
      }
    }
    console.log(JSON.stringify({jobId,runs:rows.length,shellCalls,tally:workTally(state),
      firstPark:wouldPark[0],possibleParks:wouldPark.length,lastPark:wouldPark.at(-1)},null,2));
  }
} finally { await db.end(); }
