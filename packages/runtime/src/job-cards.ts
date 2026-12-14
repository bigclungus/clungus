import { createHash } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { WorkflowNotFoundError, type Client } from '@temporalio/client'
import type { Pool } from 'pg'
import type { Store } from '../../storage/src/index.js'
import type { Route } from '../../core/src/types.js'
import { activeJob, isForegroundHandoff, type CardView } from '../../core/src/job-card.js'
import type { CardRequest } from '../../discord/src/job-cards.js'
import { assertAllowed } from '../../operator/src/control.js'
import { jobWorkflowId } from '../../workflows/src/protocol.js'
import { jobCardHistory } from './job-history.js'

interface DiscordCards {
  createThread(route:Route,anchor:string,name:string,check:()=>Promise<void>,signal:AbortSignal):Promise<Route>
  publishCard(route:Route,view:CardView,messageId:string|null,recoverSince:Date|null,editOnly?:boolean):Promise<string|null>
}
interface CardRow {
  id:string; room:string; job:string; objective:string; status:string; detail:string; version:string
  route:Route; destination:Route; message:string|null; attempted:Date|null; fingerprint:string|null
  stopping:boolean; rendered:string|null; settled:boolean
}

const cardRows="SELECT c.id::text,c.room_id AS room,c.job_id AS job,c.message_id AS message,c.attempted_at AS attempted,"+
  "c.fingerprint,c.stopping,c.settled,c.rendered_version AS rendered,j.objective,j.status,j.detail,j.updated_at::text AS version,"+
  "r.route,d.route AS destination FROM clungus_job_cards c JOIN clungus_jobs j USING(room_id,job_id) "+
  "JOIN clungus_rooms r USING(room_id) JOIN clungus_rooms d ON d.room_id=coalesce(j.thread_room_id,j.room_id) "

export function jobCardsService(db:Pool,store:Store,client:Client,allowed:string[]) {
  const admitted=(r:Route)=>allowed.includes(r.channelId) || !!r.parentId && allowed.includes(r.parentId)

  async function progressThread(row:CardRow,discord:DiscordCards) {
    if (row.destination.parentId) return row.destination
    // Modern chat jobs, old chat jobs and dreams all carry their source seq.
    const suffix=row.job.startsWith(row.room+'/') ? row.job.slice(row.room.length+1) : ''
    const seq=/^(?:dream\/)?(\d+)(?:\/|$)/.exec(suffix)?.[1]
    let anchor=seq ? await store.resolveReplyTarget(row.room,{seq:Number(seq)}) : null
    const check=()=>assertAllowed(db,row.room)
    const open=(id:string)=>discord.createThread(row.route,id,row.objective.trim().slice(0,85)||'Job progress',check,AbortSignal.timeout(20_000))
    let route:Route|undefined
    if (anchor) {
      try { route=await open(anchor) }
      catch (error) { if ((error as {code?:number}).code!==10008) throw error }
    }
    if (!route) {
      // A scheduled job or a deleted source message needs a durable starter.
      const key='job-card-starter/'+row.id
      await store.queueUpdate(row.room,key,'Job progress · '+row.objective.trim().slice(0,160))
      anchor=(await db.query("SELECT receipt FROM clungus_outbox WHERE room_id=$1 AND update_key=$2 AND state='done'",[row.room,key])).rows[0]?.receipt
      if (!anchor) return
      route=await open(anchor)
    }
    await store.registerJobThread(row.room,route,row.job)
    return route
  }

  async function render(row:CardRow,discord:DiscordCards) {
    const editOnly=row.settled||isForegroundHandoff(row.room,row.job)
    // Only cards already delivered before the policy change may be edited.
    if (editOnly && (!row.message || !row.destination.parentId)) {
      await db.query('UPDATE clungus_job_cards SET settled=true,rendered_version=NULL WHERE id=$1',[row.id])
      return
    }
    if (!admitted(row.route) || !admitted(row.destination)) throw new Error('Room no longer admitted.')
    await assertAllowed(db,row.room)
    const route=await progressThread(row,discord)
    if (!route) return
    await assertAllowed(db,'discord:'+route.channelId)
    const active=activeJob(row.status)
    const status=active && row.stopping ? 'stopping' : row.status
    const version='3/'+row.version+'/'+status
    if (row.message && row.rendered===version) return
    // Store the attempted creation before the network write; an uncertain send
    // can then be found by its stable button identity after any length of outage.
    const history=await jobCardHistory(client,db,row.job,undefined,undefined,5).catch(()=>undefined)
    if (!history && row.message && active && !row.stopping) return
    let steps=history?.steps.filter(s=>s.outcome!=='started')??[]
    if (steps.length<3 && history?.previousRun) {
      const previous=await jobCardHistory(client,db,row.job,history.previousRun,undefined,3-steps.length).catch(()=>undefined)
      if (previous) steps=[...previous.steps,...steps]
    }
    const phase=row.detail.split('. Recent tools, oldest first:')[0]!
    const view:CardView={id:row.id,objective:row.objective,status,steps,updatedAt:Math.floor(Date.parse(row.version)/1000),
      phase:status==='running' ? (history?.current ? (phase.match(/^Step \d+: /)?.[0]??'')+history.current : phase)
        : status==='waiting' || status==='failed' || status==='needs_attention' ? phase.split('\n',1)[0]! : ''}
    const fingerprint=createHash('sha256').update('3/'+JSON.stringify(view)).digest('hex')
    let message=row.message
    if (!message || row.fingerprint!==fingerprint) {
      if (!message && !row.attempted) await db.query('UPDATE clungus_job_cards SET attempted_at=now() WHERE id=$1',[row.id])
      message=await discord.publishCard(route,view,message,row.attempted,editOnly)
    }
    // A state update can become visible just before the corresponding Temporal
    // tool is scheduled. Read it again next cycle until the actual call appears.
    const cached=!row.settled && (!history || (active && /: calling /.test(phase) && !history.current)) ? null : version
    await db.query('UPDATE clungus_job_cards SET message_id=$2,fingerprint=$3,rendered_version=$4,settled=$5 WHERE id=$1',
      [row.id,message,fingerprint,cached,row.settled || !message || (!active && !!history)])
  }

  async function tick(discord:DiscordCards) {
    const lock=await db.connect()
    try {
      // A dedicated session serializes overlapping gateways without holding an
      // SQL transaction open over a Discord request. Crashes release the lock.
      if (!(await lock.query("SELECT pg_try_advisory_lock(hashtext('clungus:discord-cards')) AS ok")).rows[0].ok) return false
      try {
        const row=(await lock.query<CardRow>(cardRows+"WHERE (NOT c.settled OR (c.message_id IS NOT NULL AND c.rendered_version LIKE 'studio/%')) AND c.next_check<=now() ORDER BY c.next_check,c.id LIMIT 1")).rows[0]
        if (!row) return false
        await lock.query("UPDATE clungus_job_cards SET next_check=now()+interval '4 seconds' WHERE id=$1",[row.id])
        try { await render(row,discord) }
        catch (error) {
          await lock.query("UPDATE clungus_job_cards SET next_check=now()+interval '20 seconds' WHERE id=$1",[row.id])
          console.warn('Discord job card deferred',row.id,error instanceof Error?error.name:'error',(error as {code?:unknown})?.code)
        }
        return true
      } finally { await lock.query("SELECT pg_advisory_unlock(hashtext('clungus:discord-cards'))") }
    } finally { lock.release() }
  }

  async function interact(req:CardRequest) {
    const row=(await db.query<CardRow>(cardRows+'WHERE c.id=$1',[req.id])).rows[0]
    if (!row || !admitted(row.destination) || !admitted(row.route) || !row.destination.parentId ||
        row.destination.guildId!==req.guildId || row.destination.channelId!==req.channelId ||
        !row.message || (req.action!=='page' && row.message!==req.messageId)) return 'This card is no longer attached to this job here.'
    if (req.action==='view' || req.action==='page') return jobCardHistory(client,db,row.job,req.runId,req.before,10)
    if (!activeJob(row.status)) return 'This job is already '+row.status.replaceAll('_',' ')+'.'
    await assertAllowed(db,row.room)
    await assertAllowed(db,'discord:'+req.channelId)
    const handle=client.workflow.getHandle(jobWorkflowId(row.job))
    try {
      if (req.action==='stop') {
        await handle.cancel()
        await db.query('UPDATE clungus_job_cards SET stopping=true,next_check=now() WHERE id=$1',[row.id])
        return 'Stop requested. The job will confirm when it has stopped.'
      }
      if (req.action==='submit' && req.text?.trim() && Buffer.byteLength(req.text)<=4000) {
        await assertAllowed(db,row.room,row.job)
        await handle.signal('steer',{id:'discord-interaction/'+req.interactionId,text:req.text.trim(),reportRejection:true})
        return 'Guidance sent to this job.'
      }
    } catch (error) { if (error instanceof WorkflowNotFoundError) return 'The job has already closed.'; throw error }
    return 'Enter a direction for the job.'
  }
  return {interact,tick,async run(discord:DiscordCards,stopping:()=>boolean) {
    while (!stopping()) {
      try { if (await tick(discord)) continue }
      catch (error) { console.warn('Job card reconciler unavailable',error instanceof Error?error.name:'error') }
      await sleep(800)
    }
  }}
}
