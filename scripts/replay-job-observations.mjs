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
    const reviews=[];
    let batchStep, repeatedRead;
    function closeBatch() {
      if (repeatedRead && state.warning) reviews.push({step:batchStep,reason:repeatedRead});
      repeatedRead=undefined;
    }
    for (const row of rows) {
      const calls=new Map();
      for (const e of JSON.parse(row.transcript).events) {
        if (e.event==="signal steer") {
          closeBatch();
          state.warning=undefined;
          state.reads=[];
        }
        if (e.event.startsWith("scheduled ")) calls.set(e.activityId,e.data);
        if (!/^returned (shell|read_file|write_file|edit_file)$/.test(e.event)) continue;
        const op=calls.get(e.activityId);
        const step=Number(op?.operationId?.match(/\/step\/(\d+)\//)?.[1])+1;
        if (!step || !op?.args || typeof e.data!=="string") continue;
        if (step!==batchStep) closeBatch();
        batchStep=step;
        const name=e.event.slice("returned ".length);
        if (name==="shell") shellCalls++;
        repeatedRead=observeWork(state,step,name,op.args,e.data,true)??repeatedRead;
        if (!state.warning) repeatedRead=undefined;
      }
    }
    closeBatch();
    console.log(JSON.stringify({jobId,runs:rows.length,shellCalls,tally:workTally(state),
      firstOutcomeReview:reviews[0],possibleReviews:reviews.length,lastOutcomeReview:reviews.at(-1)},null,2));
  }
} finally { await db.end(); }
