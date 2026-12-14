import type { Client } from '@temporalio/client'
import { WorkflowNotFoundError } from '@temporalio/client'
import { ApplicationFailure } from '@temporalio/common'
import type { Pool } from 'pg'
import { setTimeout as sleep } from 'node:timers/promises'
import { jobWorkflowId } from '../../workflows/src/protocol.js'
import { readCommandOutput } from '../../platform/src/command-output.js'
import { emptyObservations, headTail, observeWork, type JobDigest } from '../../workflows/src/job-context.js'
import { actionLabel, toolReceipt } from '../../workflows/src/job-progress.js'
import type { CardHistory, CardStep } from '../../core/src/job-card.js'
import { retentionPolicy } from './retention.js'

type Entry = {id:number; at:string; event:string; activityId?:string; data?:unknown}

// A job that existed before automatic compaction can recover observations from
// its previous run without copying raw model messages or reasoning into chat.
export async function restoreArchivedContext(db:Pool,roomId:string,jobId:string) {
  const rows=await db.query(`SELECT a.transcript FROM clungus_job_runs a JOIN clungus_jobs j USING(job_id)
    WHERE j.room_id=$1 AND j.job_id=$2 ORDER BY a.started_at DESC LIMIT 3`,[roomId,jobId])
  const observations=emptyObservations()
  const digest:JobDigest={summary:'',evidence:[]}
  for (const row of rows.rows.reverse()) {
    const scheduled=new Map<string,{args:Record<string,unknown>; step:number}>()
    for (const e of JSON.parse(row.transcript).events) {
      if (e.event==='scheduled shell') {
        const match=/\/step\/(\d+)\/\d+$/.exec(e.data?.operationId??'')
        if (match && e.data?.args) scheduled.set(e.activityId,{args:e.data.args,step:Number(match[1])+1})
      } else if (e.event==='returned shell') {
        const op=scheduled.get(e.activityId)
        if (!op || typeof e.data!=='string') continue
        observeWork(observations,op.step,'shell',op.args,e.data)
        digest.evidence.push(`Step ${op.step}: ${headTail(String(op.args.command),180)} → ${headTail(e.data,250)}`)
        if (digest.evidence.length>20) digest.evidence.shift()
      }
    }
  }
  delete observations.warning
  delete observations.warnedAt
  return {observations,digest}
}
type Payloads = {payloads?:{data?:Uint8Array|null}[]|null}|null|undefined
function first(payloads:Payloads) {
  const data = payloads?.payloads?.[0]?.data
  if (!data?.length) return undefined
  return JSON.parse(Buffer.from(data).toString('utf8'))
}

async function archivedRun(db:Pool,jobId:string,run?:string) {
  const result=await db.query(`SELECT transcript FROM clungus_job_runs WHERE job_id=$1
    AND ($2::text IS NULL OR run_id=$2) ORDER BY started_at DESC LIMIT 1`,[jobId,run])
  return result.rowCount ? JSON.parse(result.rows[0].transcript) as JobRun : undefined
}

function recentToolReceipts(run:JobRun) {
  const requests=new Map(run.events.filter(e=>e.activityId && e.event.startsWith('scheduled ')).map(e=>[e.activityId,e]))
  return run.events.filter(e=>e.activityId && /^(returned|unsuccessful) (shell|write_file|edit_file|read_file|post_thread_update)$/.test(e.event))
    .slice(-3).map(e=>{
      const request=requests.get(e.activityId)?.data as {args?:Record<string,unknown>} | undefined
      const args=request?.args ?? {}, target=args.command ?? args.path
      const name=e.event.split(' ')[1]!, output=typeof e.data==='string'?e.data:JSON.stringify(e.data??null)
      let label=actionLabel(name,args)
      if (name==='shell' && typeof args.command==='string') {
        // Expose a bounded operand of a known filesystem command, never arbitrary
        // shell text, output, URLs, environment values or heredoc bodies.
        const line=args.command.trim().replace(/^cd\s+[\w./~-]+\s*&&\s*/,'').split(/[\n;&|<>]/,1)[0]!
        const operand=/^(mkdir|ls|cat|cp)\s+(?:-[a-zA-Z]+\s+)*(\/?[\w.-]+(?:\/[\w.-]+)*)\/?(?=\s|$)/.exec(line)
        if (operand && operand[2]!.length<=100) label=`${operand[1]} \`${operand[2]}\``
      }
      return {eventId:e.id,at:e.at,event:e.event,
        summary:toolReceipt(label,name,output,e.event.startsWith('unsuccessful')),
        ...(typeof target==='string' && {request:headTail(target,260)}),
        result:headTail(output,420)}
    })
}

// Keep SQL status available when a busy Temporal server cannot supply history
// inside the foreground deadline. Only material from this exact job is read.
export async function jobStatusEvidence(client:Client,db:Pool,jobId:string,closed:boolean) {
  try {
    return await client.connection.withDeadline(Date.now()+2200,async()=>{
      const saved=closed ? await archivedRun(db,jobId) : undefined
      const run=saved && !['RUNNING','CONTINUED_AS_NEW'].includes(saved.header.status) ? saved : await fetchRun(client,jobId)
      const receipts=recentToolReceipts(run)
      const previous=run.header.previousRun
      if (!receipts.length && previous) {
        const prior=await archivedRun(db,jobId,previous)
        if (prior) return {receiptsRunId:previous,recentReceipts:recentToolReceipts(prior),pending:run.header.pending}
      }
      return {receiptsRunId:run.header.runId,recentReceipts:receipts,pending:run.header.pending}
    })
  } catch {
    return {receiptStatus:'Recent receipts unavailable. The recorded job status is still available.'}
  }
}

function badCursor(message:string) { return ApplicationFailure.nonRetryable(message,'ToolInputError') }

// Discord cards are visible to the thread. Show command names, common development
// verbs and filenames, keeping environment values, heredocs and raw output private.
function cardCommand(name:string,args:Record<string,unknown>) {
  if (name!=='shell' || typeof args.command!=='string') return actionLabel(name,args)
  const line=args.command.trim().replace(/^cd\s+[\w./~-]+\s*&&\s*/,'')
  const program=/^(?:[\w./-]+\/)?([a-zA-Z][\w.-]{0,45})(?=\s|$)/.exec(line)?.[1]
  // Search literals can be credentials or user text. Keep the flags and the
  // target paths so consecutive searches can still be distinguished in Discord.
  const search=/^(grep|rg)\s+((?:(?:-[nriIHhFElwoxsRalv]+|--files|--line-number|--ignore-case|--fixed-strings)\s+)*)(.*)$/.exec(line.split('\n',1)[0]!)
  if (search) {
    const flags=search[2]!.trim()
    const filesOnly=flags.split(/\s+/).includes('--files')
    const rest=search[3]!
    const pattern=/^(?:'[^']*'|"(?:\\.|[^"\\])*"|[^\s;"'|&<>]+)(?=\s|$)\s*/.exec(rest)
    if (rest.startsWith('-') || (!filesOnly && !pattern)) return search[1]!
    const operands=filesOnly ? rest : rest.slice(pattern![0].length)
    const paths:string[]=[]
    for (const token of operands.split(/[\s;&|<>]+/)) {
      if (!token || paths.length===2 || !/^(?:\.{1,2}|\/?(?:[\w.-]+\/)+[\w.-]*|[\w.-]+\.(?:md|css|html|svg|json|[cm]?js|tsx?|rs|py|sh|yaml|yml|toml))$/.test(token)) break
      paths.push(token.length>64 ? '…'+token.slice(-63) : token)
    }
    return [search[1],flags,filesOnly?'':'…',...paths].filter(Boolean).join(' ')
  }
  const verb=/^(git|npm|pnpm|cargo|temporal|systemctl|clungus-app)\s+(status|diff|log|test|build|run|check|schedule|workflow|publish|list|show|is-active)\b(?:\s+(build|test|check|dev|list|describe|show)\b)?/.exec(line)
  if (verb) return verb[0]
  const label=actionLabel(name,args)
  return label==='shell' ? program || 'shell' : label
}

export async function jobCardHistory(client:Client,db:Pool,jobId:string,runId?:string,before?:number,limit=8,studio=false):Promise<CardHistory> {
  return client.connection.withDeadline(Date.now()+6000,async()=>{
    let run = runId ? await archivedRun(db,jobId,runId) : undefined
    if (!run) {
      try { run=await fetchRun(client,jobId,runId) }
      catch (error) {
        if (!(error instanceof WorkflowNotFoundError) || runId) throw error
        run=await archivedRun(db,jobId)
        if (!run) throw error
      }
    }
    const steps:CardStep[]=[]
    const pending=new Map<string,CardStep>()
    for (const e of run.events) {
      if (!e.activityId) continue
      const input=e.data as {operationId?:string; args?:Record<string,unknown>;round?:number}|undefined
      if (studio && e.event==='requested inference') {
        const step:CardStep={eventId:e.id,step:input?.round===undefined ? undefined : input.round+1,
          command:'Model inference',outcome:'started',kind:'inference',startedAt:e.at}
        steps.push(step)
        pending.set(e.activityId,step)
      } else if (e.event.startsWith('scheduled ') && (input?.args || e.event==='scheduled createDiscordThread' || e.event==='scheduled openDiscordImage')) {
        const number=/\/step\/(\d+)\/\d+$/.exec(input?.operationId??'')
        const step:CardStep={eventId:e.id,step:number ? Number(number[1])+1 : undefined,
          command:cardCommand(e.event.slice(10),input?.args??{}),outcome:'started',
          ...(studio && {kind:'tool',startedAt:e.at})}
        steps.push(step)
        pending.set(e.activityId,step)
      } else {
        const step=pending.get(e.activityId)
        if (!step || !/^(returned|unsuccessful) /.test(e.event)) continue
        step.outcome=e.event.startsWith('unsuccessful') ? 'interrupted' : 'done'
        if (step.startedAt) step.elapsedMs=Math.max(0,Date.parse(e.at)-Date.parse(step.startedAt))
        if (step.kind==='inference' && e.event==='returned modelStep') {
          const result=e.data as {route?:{model?:string};usage?:{input:number;cacheRead:number;cacheWrite:number;output:number}}
          step.model=result.route?.model
          if (result.usage) {
            step.inputTokens=result.usage.input+result.usage.cacheRead+result.usage.cacheWrite
            step.outputTokens=result.usage.output
          }
        }
        if (typeof e.data==='string') {
          try { const result=JSON.parse(e.data)
            if (Number.isInteger(result?.exitCode)) step.outcome='exit '+result.exitCode
            else if (result?.status==='failed') step.outcome='failed'
            if (studio && Number.isInteger(result?.exitCode)) step.exitCode=result.exitCode
            if (studio && typeof result?.output==='string') step.outputBytes=result.outputArchive?.totalBytes ?? Buffer.byteLength(result.output)
          } catch { /* Other tools return plain text. */ }
        }
        pending.delete(e.activityId)
      }
    }
    const current=run.header.status==='RUNNING' ? [...pending.values()].at(-1)?.command : undefined
    const filtered=before===undefined ? steps : steps.filter(s=>s.eventId<before)
    const page=filtered.slice(-limit)
    return {runId:run.header.runId,previousRun:run.header.previousRun,steps:page,current,
      ...(filtered.length>page.length && {older:page[0]!.eventId})}
  })
}

// The caller authorizes the job against its owner or bound progress thread.
// Resolve a fixed run before reading so continuation cannot change page IDs.
export async function readJobHistory(client:Client, db:Pool, jobId:string, args:Record<string,unknown>) {
  const {runId,before,after,eventId,offset=0,query,runOffset=0} = args
  if (args.outputRef!==undefined) {
    if ([runId,before,after,eventId,query,args.runOffset].some(v=>v!==undefined))
      throw badCursor('Page outputRef with offset alone.')
    return readCommandOutput(jobId,args.outputRef,offset)
  }
  if (runId !== undefined && (typeof runId !== 'string' || (runId !== 'first' && !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(runId))))
    throw badCursor('Use a runId from a previous page or first.')
  if ([before,after,eventId].filter(x=>x!==undefined).length>1 ||
      [before,after,eventId,offset,runOffset].some(x=>x!==undefined && (typeof x!=='number' || !Number.isSafeInteger(x) || x<0)) ||
      (offset!==0 && eventId===undefined) || (query!==undefined && (typeof query!=='string' || query.length>256)))
    throw badCursor('Use before or after to page events. Use eventId to expand one receipt, then offset to page that receipt.')
  async function get(run?:string):Promise<JobRun> {
    const cached=run && await archivedRun(db,jobId,run)
    if (cached) return cached
    try { return await fetchRun(client,jobId,run) }
    catch (error) {
      if (error instanceof WorkflowNotFoundError && !run) {
        const archived=await archivedRun(db,jobId)
        if (archived) return archived
      }
      throw error
    }
  }
  return client.connection.withDeadline(Date.now()+4500,async()=>{
    let record=await get(runId==='first'?undefined:runId)
    if (runId==='first' && record.header.firstRun && record.header.runId!==record.header.firstRun)
      record=await get(record.header.firstRun)
    if (typeof query==='string' && query && !runId && eventId===undefined) {
      const runs=await db.query(`SELECT run_id AS "runId",started_at AS "startedAt" FROM clungus_job_runs
        WHERE job_id=$1 AND run_id<>$2 AND strpos(lower(transcript),lower($3))>0
        ORDER BY started_at DESC LIMIT 9 OFFSET $4`,[jobId,record.header.runId,query,runOffset])
      return pageOf(record,{matchingArchivedRuns:runs.rows.slice(0,8),nextRunOffset:runs.rows.length>8?Number(runOffset)+8:null})
    }
    return pageOf(record)
  })

  function pageOf({header,events}:JobRun, matches?:object) {
    if (typeof eventId==='number') {
      const item=events.find(e=>e.id===eventId)
      if (!item) throw badCursor('No work event with that ID in this run. Use the runId and eventId from the same history page.')
      const full=typeof item.data==='string'?item.data:JSON.stringify(item.data??null), start=Number(offset), end=start+2400
      return JSON.stringify({...header,event:{...item,data:undefined},fragment:full.slice(start,end),nextOffset:end<full.length?end:null})
    }
    const matching=events.filter(e=>!query || JSON.stringify(e).toLowerCase().includes((query as string).toLowerCase()))
    const candidates=matching.filter(e=>(typeof before!=='number'||e.id<before)&&(typeof after!=='number'||e.id>after))
    const page=typeof after==='number' || (runId==='first' && before===undefined) ? candidates.slice(0,8) : candidates.slice(-8)
    return JSON.stringify({...header,...matches,events:page.map(({data,...e})=>{
      const s=typeof data==='string'?data:JSON.stringify(data)
      return {...e,preview:s?.slice(0,300),...(s && s.length>300 && {more:true})}
    }),older:matching.some(e=>e.id<(page[0]?.id??0))?page[0]?.id:null,
      newer:matching.some(e=>e.id>(page.at(-1)?.id??Infinity))?page.at(-1)?.id:null})
  }
}

type JobRun = Awaited<ReturnType<typeof fetchRun>>
async function fetchRun(client:Client,jobId:string,runId?:string) {
    const id=jobWorkflowId(jobId)
    const desc=await client.workflow.getHandle(id,runId).describe()
    if (desc.workflowId!==id || desc.type!=='JobWorkflow') throw new Error('Run does not belong to this job.')
    const history=await client.workflow.getHandle(id,desc.runId).fetchHistory()
    const events:Entry[] = []
    const activities = new Map<number,{type:string; name:string; activityId:string}>()
    for (const e of history.events??[]) {
      const n=Number(e.eventId), at=new Date(Number(e.eventTime?.seconds)*1000 + (e.eventTime?.nanos??0)/1e6).toISOString()
      const push=(event:string,data?:unknown,activityId?:string)=>events.push({id:n,at,event,data,activityId})
      const task=e.activityTaskScheduledEventAttributes
      if (task) {
        const type=task.activityType?.name??'activity', input=first(task.input), activityId=task.activityId!
        const name=type==='toolStep' || type==='performDiscordAction' ? input.name : type
        activities.set(n,{type,name,activityId})
        if (type==='modelStep') push('requested inference',{round:input.round},activityId)
        else if (type==='jobState') push('job state',{status:input.status,detail:input.detail},activityId)
        else push('scheduled '+name,input,activityId)
        continue
      }
      const completed=e.activityTaskCompletedEventAttributes
      const failure=e.activityTaskFailedEventAttributes
      const end=completed??failure??e.activityTaskTimedOutEventAttributes??e.activityTaskCanceledEventAttributes
      if (end) {
        const a=activities.get(Number(end.scheduledEventId))
        if (!a) continue
        if (!completed) { push('unsuccessful '+a.name,failure?.failure?.cause?.message??failure?.failure?.message??(e.activityTaskTimedOutEventAttributes?'timed out':'cancelled'),a.activityId); continue }
        if (a.type==='jobState' || a.type==='loadJobMemory' || a.type==='loadJobContext') continue
        const value=first(completed.result)
        const usage=a.type==='modelStep' ? value.assistant?.usage : undefined
        push('returned '+a.name,a.type==='modelStep' ? {text:value.text,calls:value.calls,route:value.route,
          ...(usage && {usage:{input:usage.input,cacheRead:usage.cacheRead,cacheWrite:usage.cacheWrite,output:usage.output}})} : value,a.activityId)
      } else if (e.workflowExecutionSignaledEventAttributes) {
        const signal=e.workflowExecutionSignaledEventAttributes
        push('signal '+signal.signalName,first(signal.input))
      } else if (e.timerStartedEventAttributes) push('timer set',{seconds:Number(e.timerStartedEventAttributes.startToFireTimeout?.seconds)})
      else if (e.timerFiredEventAttributes) push('timer fired')
      else if (e.workflowExecutionStartedEventAttributes) push('run started',{objective:first(e.workflowExecutionStartedEventAttributes.input)?.objective})
      else if (e.workflowExecutionFailedEventAttributes) push('run failed',e.workflowExecutionFailedEventAttributes.failure?.message)
      else if (e.workflowExecutionCompletedEventAttributes) push('run completed')
      else if (e.workflowExecutionCanceledEventAttributes || e.workflowExecutionTerminatedEventAttributes) push('run stopped')
    }
    const header={jobId,runId:desc.runId,status:desc.status.name,startedAt:desc.startTime.toISOString(),
      firstRun:history.events?.[0]?.workflowExecutionStartedEventAttributes?.firstExecutionRunId||undefined,
      previousRun:history.events?.[0]?.workflowExecutionStartedEventAttributes?.continuedExecutionRunId||undefined,
      nextRun:history.events?.at(-1)?.workflowExecutionContinuedAsNewEventAttributes?.newExecutionRunId||undefined,
      pending:desc.raw.pendingActivities?.map(a=>{
        const progress = a.activityType?.name === 'toolStep' ? first(a.heartbeatDetails) : undefined
        const shell = typeof progress?.outputTail === 'string' && typeof progress.operationId === 'string'
          ? {operationId:progress.operationId,totalBytes:progress.totalBytes,outputTail:progress.outputTail.slice(-1200)} : undefined
        return {activityId:a.activityId,type:a.activityType?.name,state:a.lastStartedTime?'started':'scheduled',attempt:a.attempt,
          ...(shell && {shell,lastHeartbeatAt:a.lastHeartbeatTime ? new Date(Number(a.lastHeartbeatTime.seconds)*1000).toISOString() : undefined})}
      })}
    return {header,events}
}

export async function archiveJobRuns(client:Client,db:Pool,signal:AbortSignal) {
  let lastScan=0
  while (!signal.aborted) {
    try {
      const began=Date.now()
      let incomplete=false
      const since=lastScan ? " AND CloseTime >= '"+new Date(lastScan-300000).toISOString()+"'" : ""
      const cutoff=Date.now()-retentionPolicy.jobRunDays*86_400_000
      await client.connection.withAbortSignal(signal,async()=>{
        for await (const run of client.workflow.list({query:"WorkflowType = 'JobWorkflow' AND ExecutionStatus != 'Running'"+since})) {
          if (signal.aborted) break
          if (!run.workflowId.startsWith('job:')) continue
          if (run.startTime.getTime() < cutoff) continue
          const jobId=run.workflowId.slice(4)
          const missing=await db.query(`SELECT 1 FROM clungus_jobs WHERE job_id=$1 AND NOT EXISTS
            (SELECT 1 FROM clungus_job_runs WHERE job_id=$1 AND run_id=$2) LIMIT 1`,[jobId,run.runId])
          if (!missing.rowCount) continue
          try {
            const transcript=await client.connection.withDeadline(Date.now()+30000,()=>fetchRun(client,jobId,run.runId))
            await db.query('INSERT INTO clungus_job_runs(job_id,run_id,started_at,transcript) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING',
              [jobId,run.runId,run.startTime,JSON.stringify(transcript)])
          } catch (error) {
            if (!signal.aborted && !(error instanceof WorkflowNotFoundError)) {
              incomplete=true
              console.warn('Job run archive deferred',run.runId)
            }
          }
        }
      })
      if (!incomplete) lastScan=began
    } catch { if (!signal.aborted) console.warn('Job history archive scan deferred') }
    await sleep(60000,undefined,{signal}).catch(()=>{})
  }
}
