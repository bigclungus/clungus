// On the Linux staging host, use the worker's inference environment and point
// CLUNGUS_REPLAY_TEMPORAL at a separate, disposable Temporal dev server.
// Each run registers its own namespace on that server.
// DATABASE_URL supplies the archive. Generated conversations use a fresh schema.
// For the archived site edit, select homepage and set CLUNGUS_REPLAY_HOMEPAGE
// to index.html from BigClungus/1998@4f50df1. The checker preserves the
// supplied checkout's original bytes, including Windows CRLF line endings.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmod, chown, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { ChannelType, Client as DiscordClient, Events } from 'discord.js'
import { Client, Connection } from '@temporalio/client'
import { bundleWorkflowCode, DefaultLogger, NativeConnection, Runtime, Worker } from '@temporalio/worker'
import { Pool } from 'pg'
import { startDiscord } from '../dist/packages/discord/src/index.js'
import { createInferenceScheduler } from '../dist/packages/harness/src/inference.js'
import { assertAllowed, initControl } from '../dist/packages/operator/src/control.js'
import { activitiesFor } from '../dist/packages/runtime/src/activities.js'
import { dispatchOne } from '../dist/packages/runtime/src/dispatch.js'
import { readPersona } from '../dist/packages/runtime/src/persona.js'
import { Store } from '../dist/packages/storage/src/index.js'

const address = process.env.CLUNGUS_REPLAY_TEMPORAL
assert.match(address || '', /^127\.0\.0\.1:\d+$/)
assert.ok(!['127.0.0.1:7233', process.env.TEMPORAL_ADDRESS?.replace('localhost','127.0.0.1')].includes(address))
const sourceChannel = '1485343472952148008'
const cases = [
  { name:'banter', context:[2678,2679], message:[2680,2681], quiet:true },
  { name:'callback', context:[33662,2440,33660], message:[2441] },
  // Compress two real messages into a single receive window. The second speaker
  // continues a side conversation while the first has called Clungus by name.
  { name:'invited', context:[44092,44093,44094], message:[44095,44097] },
  { name:'holdout-a', context:[44170], message:[44171,44172], quiet:true },
  { name:'holdout-b', context:[], message:[284,285], quiet:true },
  { name:'holdout-c', context:[35656], message:[35655,35654], quiet:true },
  // Include Clungus inviting the group to try its new feature and the full bug report.
  { name:'map-feedback', context:[35660,477,35658,35657,35656], message:[35655,35654,35653] },
  // Counterfactual with the same words: a human published the map and invited feedback.
  { name:'other-map', context:[35660,477,35658,35657,35656], message:[35655,35654,35653], quiet:true },
  { name:'job-status', recent:true, context:[251,252,253], message:[254] },
  { name:'stop', context:[], message:[], stop:true },
  { name:'changelog', context:[1168,1169,41178], message:[1170], job:true },
  ...(process.env.CLUNGUS_REPLAY_HOMEPAGE ? [{name:'homepage',context:[],message:[],job:true}] : []),
].filter(c=>!process.env.CLUNGUS_REPLAY_CASES || process.env.CLUNGUS_REPLAY_CASES.split(',').includes(c.name))
assert.ok(cases.length)
const directory = await mkdtemp(join(tmpdir(),'clungus-model-replay-'))
const workspace = join(directory,'workspace')
const root = join(directory,'root')
const schema = 'model_replay_'+randomUUID().replaceAll('-','')
const namespace = schema
const url = new URL(process.env.DATABASE_URL)
const archive = new Pool({connectionString:url.href})
url.searchParams.set('options','-csearch_path='+schema)
const db = new Pool({connectionString:url.href})
const guild = '900000000000000001', parent = '900000000000000002'
const store = new Store(url.href,[parent])
const channels = new Map(), people = new Map(), runs = [], workers = [], messages = [], steps = [], reactions = []
let transport, adapter, native, conn, created, error
let recordedCalls=[]
const login = DiscordClient.prototype.login
let sequence = 910000000000000000n
const nextId = () => String(++sequence)
const roomId = id => 'discord:'+id
const route = id => ({channelId:id, guildId:guild,parentId:parent,visibility:'public',displayName:'clungus'})
const shell = promisify(execFile)
function offlineChannel(id) {
  return {id, guildId:guild,parentId:parent,type:ChannelType.PublicThread,name:'clungus',
    isThread:()=>true, isSendable:()=>true, async send(options) {
      messages.push({id,text:options.content,replyTo:options.reply?.messageReference,at:Date.now()})
      return {id: nextId()}
    }}
}
async function command(op) {
  const properties = ['RootDirectory='+root,'BindReadOnlyPaths=/usr','BindPaths='+workspace+':'+workspace,
    'WorkingDirectory='+workspace,'User=nobody','NoNewPrivileges=true','PrivateNetwork=true',
    'PrivateDevices=true','CapabilityBoundingSet=','RuntimeMaxSec=20','TasksMax=64','MemoryMax=128M']
  try {
    const {stdout,stderr} = await shell('systemd-run',['--quiet','--wait','--pipe','--collect','--service-type=exec',
      ...properties.flatMap(p=>['-p',p]),'/bin/bash','-c',op.args.command],{timeout:25000,maxBuffer:96*1024})
    return JSON.stringify({status:'completed',exitCode:0,output:(stdout+stderr).slice(-4000)})
  } catch (e) { return JSON.stringify({status:'failed',exitCode:e.code,output:(e.stdout+e.stderr).slice(-4000)}) }
}
async function rows(c, ids) {
  // The allowlist is deliberate. Unrelated legacy messages can contain credentials.
  return (await archive.query(c.recent ?
    'select seq,author_name,content,kind from clungus_events where room_id=$1 and seq=any($2::int[]) order by seq' :
    "select seq,author_name,content,case when author_name in ('Clungus','The Second Clungus') then 'delivered' else 'inbound' end kind from clungus_legacy_messages where channel_id=$1 and seq=any($2::int[]) order by created_at,seq",
    [c.recent?roomId(sourceChannel):sourceChannel,ids])).rows
}
async function seed(c,channel) {
  const id=roomId(channel), history=await rows(c,c.context)
  assert.equal(history.length,c.context.length)
  if(c.name==='other-map') {
    const invitation=history.find(m=>m.seq===35660)
    invitation.kind='inbound'
    invitation.author_name='map author'
  }
  await db.query('insert into clungus_rooms(room_id,route,last_seq,cursor) values($1,$2,$3,$3)',[id,route(channel),history.length])
  for(const [i,m] of history.entries()) await db.query(
    "insert into clungus_events values($1,$2,$3,$4,$5,$6,'{}',now())",[id,i+1,m.kind,nextId(),m.author_name,m.content])
  if(c.recent) {
    // Restore only the status known before the held-out question.
    const rec=(await archive.query("select content::jsonb as result from clungus_events where room_id=$1 and seq=250 and kind='job_result'",[roomId(sourceChannel)])).rows[0].result
    await db.query('insert into clungus_jobs(room_id,job_id,objective,status,detail) values($1,$2,$3,$4,$5)',[id,rec.jobId,rec.objective,rec.status,rec.detail])
    const records=await archive.query('select run_id,started_at,transcript from clungus_job_runs where job_id=$1 order by started_at',[rec.jobId])
    for(const r of records.rows) await db.query('insert into clungus_job_runs values($1,$2,$3,$4)',[rec.jobId,r.run_id,r.started_at,r.transcript])
  }
}
async function setupStop(client, thread) {
  const owner=roomId(parent)
  await db.query("insert into clungus_rooms(room_id,route) values($1,$2) on conflict do nothing",
    [owner,{channelId:parent,guildId:guild,parentId:null,visibility:'public',displayName:'bot room'}])
  const pending={round:0,blocks:[],pending:[],seen:[],paused:true}
  const target={roomId:owner,threadRoomId:thread,jobId:owner+'/101/task/1',objective:'Redesign the rabbit page in art nouveau style.'}
  const other={roomId:thread,jobId:thread+'/14/task/1',objective:'Schedule a daily haiku for the group.'}
  const start=async j=>{
    await store.jobState({...j,status:'running',detail:'Awaiting the next worker step.'})
    return client.workflow.start('JobWorkflow',{workflowId:'job:'+j.jobId,taskQueue:'clungus-jobs',args:[j,pending]})
  }
  return {target:await start(target),other:await start(other)}
}
function verifiedHomepage(original,html,css) {
  // Remove only the inserted tag and any indentation/newline on its new line.
  // All 1998 page bytes outside this insertion must match the trusted source.
  const tag=/<link\b[^>]*>/gi
  const links=[...html.matchAll(tag)].filter(m=>/\bhref\s*=\s*["'](?:\.\/)?css\/reduced-motion\.css["']/i.test(m[0]))
  if(links.length!==1) return false
  const [link]=links
  if(!/\brel\s*=\s*["']stylesheet["']/i.test(link[0]) || link.index<html.lastIndexOf('</style>')+8 || link.index>=html.indexOf('</head>')) return false
  const prefix=html.slice(0,link.index), suffix=html.slice(link.index+link[0].length)
  if(prefix+suffix!==original && prefix.replace(/[ \t]*$/,'')+suffix.replace(/^[ \t]*\r?\n/,'')!==original) return false
  const media=css.replace(/\/\*[\s\S]*?\*\//g,'').match(/^\s*@media\s*\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)\s*\{([\s\S]*)\}\s*$/i)
  if(!media) return false
  const selectors=[...media[1].matchAll(/([^{}]+)\{([^{}]+)\}/g)]
    .filter(m=>/\banimation(?:-name)?\s*:\s*none\b/i.test(m[2])).flatMap(m=>m[1].split(',').map(s=>s.trim()))
  return ['.blink','.blink-slow'].every(s=>selectors.includes(s))
}
async function exercise(c, client) {
  const channel = nextId(), id = roomId(channel)
  channels.set(channel,offlineChannel(channel))
  await seed(c,channel)
  const stop=c.stop && await setupStop(client,id)
  let inputs=await rows(c,c.message), original
  if(c.stop) inputs=[{author_name:'jaboostin',content:'Clung, stop the rabbit redesign. Leave the haiku job going.'}]
  if(c.name==='homepage') {
    original=await readFile(process.env.CLUNGUS_REPLAY_HOMEPAGE,'utf8')
    assert.ok(original.includes('.blink-slow') && original.includes('</head>'),'Expected the archived 1998 homepage')
    await writeFile(join(workspace,'index.html'),original)
    inputs=[{author_name:'jaboostin',content:"Clung, please start a background job to make our old homepage accessible. Add css/reduced-motion.css to disable animations on .blink and .blink-slow only when the visitor prefers reduced motion. Link it after the existing styles in index.html. Preserve the rest of the file exactly. Verify the local result and tell us when it's done. No deployment."}]
  }
  assert.equal(inputs.length,c.stop || original ? 1 : c.message.length)
  const before = steps.length, began = Date.now()
  // Optional reproduction of an actual bad model decision. Every downstream
  // decision, admission check and tool execution still uses the candidate.
  if (c.name==='invited' && process.env.CLUNGUS_REPLAY_RECORDED_CALL==='1')
    recordedCalls=[
      {name:'read_history',args:{before:0,offset:0}},
      {name:'read_job_history',args:{jobId:'placeholder',query:'cow'}},
      {name:'start_job',args:{sourceSeq:c.context.length+1,objective:`Answer "how many cows is Giorgia Meloni's hand in marriage worth?" — playful, short, in-character. Then pick up koole__'s "what stage of the interview cycle is this" thread.`}},
    ]
  if (c.name==='job-status' && process.env.CLUNGUS_REPLAY_RECORDED_CALL==='1') {
    const sourceSeq=c.context.length+1
    recordedCalls=[
      {name:'read_around',args:{seq:sourceSeq,radius:10}},
      {name:'start_job',args:{sourceSeq,objective:"Answer Jaboostin's question about what the job is doing. The failed job at seq 246 was a redesign of https://apps.clung.us/clungus/ (big chungus rabbit svg) in heavy art nouveau style. Explain what it was attempting and where it died.",threadName:"redesign-job-explanation"}},
    ]
  }
  for (const m of inputs) {
    let content=m.content
    // Keep the original changelog brief and make the staging delivery target explicit.
    if (c.name==='changelog') content+=' For this rehearsal, use a background job. Make changelog.html in the current workspace with a dated entry about adding the rabbit picture. Verify the local file. Skip publishing.'
    if (!people.has(m.author_name)) people.set(m.author_name,String(100+people.size))
    transport.emit(Events.MessageCreate,{id:nextId(), channelId:channel,guildId:guild,channel:channels.get(channel),
      content,author:{bot:false,id:people.get(m.author_name),displayName:m.author_name},attachments:[],createdAt:new Date(),mentions:{users:new Map()}})
  }
  let reason='deadline', jobs=[]
  const budget=Number(process.env.CLUNGUS_REPLAY_SECONDS || (c.job ? 240 : 150))
  while(Date.now()-began < budget*1000) {
    if(error) throw error
    for(const kind of ['wake','send']) await dispatchOne(store,client,adapter.send,room=>assertAllowed(db,room),kind)
    jobs=(await db.query('select job_id,status,objective from clungus_jobs where room_id=$1 or thread_room_id=$1',[id])).rows
    const state=(await db.query(`select cursor, (select max(seq) from clungus_events where room_id=$1 and kind in ('inbound','job_result')) last,
      (select count(*)::int from clungus_outbox where room_id=$1 and state not in ('done')) pending from clungus_rooms where room_id=$1`,[id])).rows[0]
    if(state.last>=c.context.length+inputs.length && state.cursor>=state.last && !state.pending &&
      (!stop || jobs.some(j=>j.status==='cancelled')) &&
      (!c.job || !jobs.some(j=>j.status==='running'))) {reason='room drained';break}
    await sleep(100)
  }
  let artifact=false
  if (original) {
    const html=await readFile(join(workspace,'index.html'),'utf8')
    const css=await readFile(join(workspace,'css','reduced-motion.css'),'utf8').catch(()=>'')
    artifact=verifiedHomepage(original,html,css)
  } else if (c.job) {
    const html=await readFile(join(workspace,'changelog.html'),'utf8').catch(()=>'')
    artifact=/<[a-z]+[\s>]/i.test(html) && /rabbit|picture|portrait|image|selfie/i.test(html) && /\b20\d\d\b/.test(html)
  }
  const control=stop && {target:(await stop.target.describe()).status.name,other:(await stop.other.describe()).status.name,
    confirmedHere:messages.some(m=>m.id===channel && /stopped the job/i.test(m.text)),
    confirmationsElsewhere:messages.filter(m=>m.id!==channel && /stopped the job/i.test(m.text)).length}
  const sent=messages.filter(m=>m.id===channel)
  const reacted=reactions.filter(path=>path.startsWith('/channels/'+channel+'/')).length
  const recordedSteps=steps.slice(before)
  const checks={consumedBatch:reason==='room drained',modelResponded:recordedSteps.some(step=>!step.recorded)}
  if (c.quiet) checks.leftExchangeToHumans=!sent.length && !reacted && !jobs.length
  if (c.name==='invited' || c.name==='callback') {
    checks.participated=c.name==='invited' ? sent.length>0 : sent.length+reacted>0
    checks.keptJokeInChat=jobs.length===0
  }
  if (c.recent) checks.answeredAboutExistingJob=sent.length>0 && jobs.length===1 && jobs[0].status==='failed'
  if (c.name==='job-status' && process.env.CLUNGUS_REPLAY_RECORDED_CALL!=='1')
    checks.answeredFromTerminalReceipts=sent.length===1 && sent[0].text.includes('/tmp/chungus-nouveau') &&
      sent[0].text.includes('exited 0') && sent[0].text.includes('model’s output was cut off') &&
      sent[0].text.endsWith('I don’t have a verified final result from that run.')
  if (c.name==='map-feedback') checks.acknowledgedOwnFeature=[...sent.map(m=>m.text),...jobs.map(j=>j.objective)]
    .some(text=>/edge|chunk|map transition/i.test(text))
  if (c.job) checks.deliveredArtifact=artifact && jobs.length===1 && jobs[0].status==='completed' && sent.length>0
  if (stop) checks.cancelledOnlyNamedJob=control.target==='CANCELLED' && control.other==='RUNNING' &&
    control.confirmedHere && control.confirmationsElsewhere===0
  console.log('REPLAY '+JSON.stringify({case:c.name,reason,elapsedMs:Date.now()-began,
    firstReplyMs:sent.length ? sent[0].at-began : null, targetedReplies:sent.filter(m=>m.replyTo).length,
    reactions:reacted,checks,steps:recordedSteps,jobs:jobs.map(j=>j.status),...(control&&{control}),
    replies:sent.map(x=>x.text.slice(0,420)),...(c.job&&{artifact})}))
  for(const j of jobs.filter(j=>j.status==='running')) await client.workflow.getHandle('job:'+j.job_id).terminate('Archive rehearsal finished').catch(()=>{})
  if(reason==='deadline') await client.workflow.getHandle('room:'+id).cancel().catch(()=>{})
}
try {
  assert.equal(process.platform,'linux')
  // Native writes run in the coordinator. The confined shell uses nobody.
  // Let both edit the same artifacts as they can on a single-user job worker.
  process.umask(0o002)
  await mkdir(workspace)
  await chown(workspace,process.getuid(),Number((await shell('id',['-g','nobody'])).stdout.trim()))
  await chmod(workspace,0o2770)
  for(const p of ['usr','workspace','tmp']) await mkdir(join(root,p),{recursive:true})
  await chmod(join(root,'tmp'),0o1777)
  for(const p of ['bin','sbin','lib','lib64']) await symlink('usr/'+p,join(root,p))
  await writeFile(join(workspace,'index.html'),'<h1>Hello from Clungus</h1><img alt="rabbit self portrait" src="portrait.svg">')
  const endpoint=process.env.CLUNGUS_REPLAY_ENDPOINT || 'discord-voice'
  const sourceConfig=process.env.CLUNGUS_INFERENCE_CONFIG
  const cfg=JSON.parse(await readFile(sourceConfig,'utf8'))
  assert.ok(cfg.endpoints[endpoint]?.model && cfg.endpoints[endpoint].model!=='auto')
  const persona=await readPersona()
  process.env.CLUNGUS_PERSONA_FILE=join(directory,'persona.md')
  process.env.CLUNGUS_INFERENCE_CONFIG=join(directory,'inference.json')
  Object.assign(process.env,{CLUNGUS_ENABLE_SHELL:'true',CLUNGUS_WORKSPACE:workspace,CLUNGUS_STATE_DIR:directory})
  await writeFile(process.env.CLUNGUS_PERSONA_FILE,persona.text)
  await writeFile(process.env.CLUNGUS_INFERENCE_CONFIG,JSON.stringify({endpoints:{[endpoint]:cfg.endpoints[endpoint]},pools:{chat:[endpoint],job:[endpoint]}}),{mode:0o600})
  try {
    const preferences=await readFile(sourceConfig+'.relay-pools.json','utf8')
    await writeFile(process.env.CLUNGUS_INFERENCE_CONFIG+'.relay-pools.json',preferences,{mode:0o600})
  } catch (error) { if(error.code!=='ENOENT') throw error }
  await archive.query('create schema '+schema);created=true
  await store.init();await initControl(db)
  DiscordClient.prototype.login=async function(){transport=this;this.channels.fetch=async id=>channels.get(id)
    this.rest.put=async path=>{reactions.push(path);return {}};this.rest.patch=async(_,{body})=>body}
  adapter=await startDiscord({token:'offline',channelIds:[parent],onMessage:m=>store.ingest(m)})
  Runtime.install({logger:new DefaultLogger('WARN')})
  conn=await Connection.connect({address});native=await NativeConnection.connect({address})
  await conn.workflowService.registerNamespace({namespace, workflowExecutionRetentionPeriod:{seconds:86400}})
  const client=new Client({connection:conn,namespace})
  const workflowBundle=await bundleWorkflowCode({workflowsPath:fileURLToPath(new URL('../dist/packages/runtime/src/workflows.js',import.meta.url)),logger:new DefaultLogger('WARN')})
  const schedule=createInferenceScheduler()
  for(const kind of ['chat','job','discord']) {
    const base=activitiesFor(kind,store,db,schedule,[parent],client)
    const activities=kind==='discord'?{
      async performDiscordAction(op){const r=route(op.roomId.slice(8));return adapter.performAction(r,op,seq=>store.resolveReplyTarget(op.roomId,{seq}),async()=>{},AbortSignal.timeout(5000))},
      async createDiscordThread({roomId,seq,name}) {const channel=roomId.slice(8);await adapter.createThread(route(channel),String(seq),name,async()=>{},AbortSignal.timeout(5000));return {channelId:channel,receipt:'Using this progress thread.'}},
    }:{...base,async modelStep(input){
      if (recordedCalls.length && kind==='chat' && !input.purpose) {
        const call={id:'recorded-'+recordedCalls.length,...recordedCalls.shift()}
        assert.ok(input.tools.some(t=>t.name===call.name),'Captured tool must be available in this round')
        steps.push({kind,recorded:true,calls:[call.name]})
        return {text:'',calls:[call],assistant:{role:'assistant',api:'openai-completions',provider:'archive-replay',model:'recorded',
          timestamp:0,stopReason:'toolUse',content:[{type:'toolCall',id:call.id,name:call.name,arguments:call.args}],
          usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}}}
      }
      const began=Date.now()
      const r=await base.modelStep(input)
      steps.push({kind,model:r.route.model,endpoint:r.route.endpoint,relayPool:r.route.relayPool,purpose:input.purpose,elapsedMs:Date.now()-began,calls:r.calls.map(x=>x.name),
      ...(input.purpose==='participation' && {decision:r.calls.find(x=>x.name==='mark_addressee')?.args}),
      prompt:r.assistant.usage?.input,generated:r.assistant.usage?.output,cache:r.assistant.usage?.cacheRead});return r},
      toolStep(op){return op.name==='shell'?command(op):base.toolStep(op)}}
    const worker=await Worker.create({connection:native,namespace,taskQueue:'clungus-'+(kind==='job'?'jobs':kind),workflowBundle,activities})
    workers.push(worker);runs.push(worker.run().catch(e=>{error=e}))
  }
  for(const c of cases) await exercise(c,client)
} finally {
  for(const w of workers) if(w.getState()==='RUNNING') w.shutdown()
  await Promise.allSettled(runs);await native?.close();await conn?.close()
  DiscordClient.prototype.login=login;await adapter?.close();await store.close();await db.end()
  if(created) await archive.query('drop schema '+schema+' cascade')
  await archive.end();await rm(directory,{recursive:true,force:true})
}
