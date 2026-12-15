import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { Client } from '@temporalio/client'
import type { Pool } from 'pg'
import type { Route } from '../../core/src/types.js'
import type { CardHandler } from '../../discord/src/job-cards.js'
import { jobCardHistory } from './job-history.js'
import { watchFeed, type WatchConfig } from './clungcraft-watch.js'

type Access = { writable:boolean; guildName:string; channelName:string }
type Session = {userId:string; route:Route; access:Access; checked:number; until:number; watchOnly:boolean}
type Job = {id:string; cardId:string|null; messageId:string|null; objective:string; status:string; detail:string; updatedAt:Date}
const id=/^[1-9]\d{16,19}$/
const runId=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
const directory=new URL('./job-studio-web/',import.meta.url)
const staticTypes=new Map([
  ['/', ['index.html','text/html; charset=utf-8']],
  ['/studio.css',['studio.css','text/css; charset=utf-8']],
  ['/studio.js',['studio.js','text/javascript; charset=utf-8']],
  ['/watch.js',['watch.js','text/javascript; charset=utf-8']],
])
const permissionError='You need access to this Clungus channel in Discord.'

class StudioError extends Error {
  constructor(readonly status:number,message:string){super(message)}
}

function respond(res:ServerResponse,status:number,body:unknown) {
  res.writeHead(status,{'content-type':'application/json; charset=utf-8','cache-control':'no-store'})
    .end(JSON.stringify(body))
}

async function body(req:IncomingMessage) {
  if (!req.headers['content-type']?.startsWith('application/json')) throw new StudioError(415,'Expected a JSON request.')
  const chunks:Buffer[]=[]
  let length=0
  for await (const chunk of req) {
    length+=chunk.length
    if (length>8192) throw new StudioError(413,'Request is too large.')
    chunks.push(chunk)
  }
  let value:unknown
  try {value=JSON.parse(Buffer.concat(chunks).toString('utf8'))} catch {throw new StudioError(400,'Invalid request.')}
  if (!value || typeof value!=='object' || Array.isArray(value)) throw new StudioError(400,'Invalid request.')
  return value as Record<string,unknown>
}

interface StudioOptions {
  db:Pool
  temporal:Client
  applicationId:string
  secret?:string
  watch?:WatchConfig
  access:(route:Route,user:string)=>Promise<Access|undefined>
  interact:CardHandler
}

export async function startJobStudio(options:StudioOptions,port=18781) {
  const {db,temporal,applicationId,secret}=options
  const watch=watchFeed(options.watch)
  const sessions=new Map<string,Session>()
  const liveTrace=new Map<string,{until:number; result:ReturnType<typeof jobCardHistory>}>()
  const allowedOrigin='https://'+applicationId+'.discordsays.com'
  const jobsSql='SELECT j.job_id AS id,j.objective,j.status,j.detail,j.updated_at AS "updatedAt",'+
    'c.id::text AS "cardId",c.message_id AS "messageId" FROM clungus_jobs j '+
    'LEFT JOIN clungus_job_cards c USING(room_id,job_id) WHERE coalesce(j.thread_room_id,j.room_id)=$1'

  async function access(route:Route,userId:string) {
    try {
      const result=await options.access(route,userId)
      if (result) return result
    } catch (error) {
      const status=(error as {status?:number}).status
      if (status!==403 && status!==404) throw new StudioError(503,'Discord permissions could not be checked. Try again shortly.')
    }
    throw new StudioError(403,permissionError)
  }

  async function signIn(req:IncomingMessage,res:ServerResponse) {
    if (!secret) throw new StudioError(503,'Discord sign-in has not been configured yet.')
    const {code,channelId,guildId}=await body(req)
    if (typeof code!=='string' || !/^[\w.-]{1,512}$/.test(code) ||
        typeof channelId!=='string' || !id.test(channelId) || typeof guildId!=='string' || !id.test(guildId))
      throw new StudioError(400,'Launch Job Status from a Clungus server channel or a job thread.')
    const recorded=(await db.query<{route:Route}>('SELECT route FROM clungus_rooms WHERE room_id=$1',['discord:'+channelId])).rows[0]?.route
    const canWatch=!!watch?.allows(channelId)
    // A voice channel may have no messages. Verify the actual channel, guild
    // and member through Discord and limit that session to the spectator.
    const route=recorded ?? (canWatch ? {channelId,guildId,parentId:null} : undefined)
    if (!route || route.guildId!==guildId || route.channelId!==channelId) throw new StudioError(403,permissionError)
    const token=await fetch('https://discord.com/api/v10/oauth2/token',{
      method:'POST',body:new URLSearchParams({client_id:applicationId,client_secret:secret,grant_type:'authorization_code',code}),
      redirect:'error',signal:AbortSignal.timeout(6000),
    })
    if (!token.ok) throw new StudioError(token.status===429 || token.status>=500 ? 503 : 401,'Discord could not authorize this Activity. Reopen it to retry.')
    const credentials=await token.json() as {access_token?:string;expires_in?:number}
    if (!credentials.access_token) throw new StudioError(401,'Discord did not return an access token.')
    const me=await fetch('https://discord.com/api/v10/users/@me',{
      headers:{authorization:'Bearer '+credentials.access_token},redirect:'error',signal:AbortSignal.timeout(6000),
    })
    if (!me.ok) throw new StudioError(401,'Discord could not verify your account.')
    const user=await me.json() as {id:string;global_name?:string;username:string}
    if (!id.test(user.id)) throw new StudioError(401,'Discord could not verify your account.')
    const roomAccess=await access(route,user.id)
    const now=Date.now()
    for (const [key,value] of sessions) if (value.until<=now) sessions.delete(key)
    const session=randomBytes(32).toString('base64url')
    const lifespan=Math.min(60*60_000,Number(credentials.expires_in ?? 3600)*1000)
    sessions.set(session,{userId:user.id,route,access:roomAccess,checked:now,until:now+lifespan,watchOnly:!recorded})
    respond(res,200,{accessToken:credentials.access_token,session,user:user.global_name??user.username,room:roomAccess,canWatch,watchOnly:!recorded})
  }

  async function request(req:IncomingMessage,res:ServerResponse) {
    const url=new URL(req.url??'/','http://localhost')
    res.setHeader('x-content-type-options','nosniff')
    res.setHeader('referrer-policy','no-referrer')
    if (req.method==='GET' && url.pathname==='/healthz') {res.writeHead(204).end();return}
    const file=staticTypes.get(url.pathname)
    if (req.method==='GET' && file) {
      const content=await readFile(new URL(file[0]!,directory))
      res.writeHead(200,{'content-type':file[1]!, 'cache-control':'no-cache',
        'content-security-policy':"default-src 'self'; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'self' https://discord.com https://*.discord.com https://discordapp.com https://*.discordapp.com https://*.discordsays.com"}).end(content)
      return
    }
    if (req.method==='GET' && url.pathname==='/api/config') {respond(res,200,{applicationId,enabled:!!secret});return}
    if (req.method==='POST' && req.headers.origin && req.headers.origin!==allowedOrigin) throw new StudioError(403,'Open this Activity in Discord.')
    if (req.method==='POST' && url.pathname==='/api/session') {await signIn(req,res);return}
    if (!url.pathname.startsWith('/api/')) throw new StudioError(404,'Page not found.')
    const key=req.headers.authorization?.match(/^Bearer ([\w-]{43})$/)?.[1]
    const session=key ? sessions.get(key) : undefined
    const now=Date.now()
    if (!session || now>=session.until) {
      if (key) sessions.delete(key)
      throw new StudioError(401,'Your Discord session expired. Reopen Job Status to connect.')
    }
    if (now-session.checked>=15_000 || req.method==='POST') {
      session.access=await access(session.route,session.userId)
      session.checked=now
    }
    if (url.pathname.startsWith('/api/watch/')) {
      res.setHeader('cache-control','private, no-store')
      if (!watch?.allows(session.route.channelId)) throw new StudioError(403,permissionError)
      if (req.method!=='GET') throw new StudioError(405,'Read only.')
      if (url.search) throw new StudioError(400,'Unexpected query.')
      await watch.serve(url.pathname.slice('/api/watch'.length),res)
      return
    }
    if (session.watchOnly) throw new StudioError(403,permissionError)
    const room='discord:'+session.route.channelId
    if (req.method==='GET' && url.pathname==='/api/jobs') {
      const jobs=await db.query<Job>(jobsSql+" ORDER BY (j.status IN ('running','waiting')) DESC,j.updated_at DESC LIMIT 40",[room])
      respond(res,200,{jobs:jobs.rows.map(({messageId,...job})=>({...job,detail:job.detail.split('. Recent tools, oldest first:')[0],
        canControl:!!messageId&&session.access.writable})),room:session.access})
      return
    }
    if (!['/api/trace','/api/control'].includes(url.pathname)) throw new StudioError(404,'Page not found.')
    const jobId=url.searchParams.get('job')
    if (!jobId || jobId.length>350) throw new StudioError(400,'Choose a job in this channel.')
    const job=(await db.query<Job>(jobsSql+' AND j.job_id=$2',[room,jobId])).rows[0]
    if (!job) throw new StudioError(404,'This job is unavailable in this channel.')

    if (req.method==='GET' && url.pathname==='/api/trace') {
      const run=url.searchParams.get('run')??undefined
      const beforeValue=url.searchParams.get('before')
      const before=beforeValue===null ? undefined : Number(beforeValue)
      if ((run && !runId.test(run)) || (before!==undefined && (!Number.isSafeInteger(before) || before<1)))
        throw new StudioError(400,'Invalid trace page.')
      const load=()=>jobCardHistory(temporal,db,job.id,run,before,35,true)
      if (run || before) {respond(res,200,await load());return}
      let current=liveTrace.get(job.id)
      if (!current || current.until<now) {
        if (liveTrace.size>=64) liveTrace.delete(liveTrace.keys().next().value!)
        current={until:now+4000,result:load()}
        liveTrace.set(job.id,current)
      }
      respond(res,200,await current.result)
      return
    }
    if (req.method==='POST' && url.pathname==='/api/control') {
      if (!session.access.writable || !job.cardId || !job.messageId) throw new StudioError(403,'You need permission to send messages in the progress thread.')
      const {action,text,requestId}=await body(req)
      if ((action!=='steer'&&action!=='stop') || typeof requestId!=='string' || !runId.test(requestId) ||
          (action==='steer' && (typeof text!=='string' || !text.trim() || Buffer.byteLength(text)>4000)))
        throw new StudioError(400,'Enter a direction of at most 4,000 UTF-8 bytes or request a stop.')
      const result=await options.interact({id:job.cardId,action:action==='steer'?'submit':'stop',
        guildId:session.route.guildId!,channelId:session.route.channelId,messageId:job.messageId,
        interactionId:requestId,text:typeof text==='string'?text:undefined})
      respond(res,200,{result})
      return
    }
    throw new StudioError(405,'Unsupported request method.')
  }

  const server=createServer((req,res)=>{
    void request(req,res).catch(error=>{
      if (res.headersSent) {res.destroy();return}
      if (error instanceof StudioError) {respond(res,error.status,{error:error.message});return}
      console.warn('Job Studio request unavailable',error instanceof Error?error.name:'unknown')
      respond(res,503,{error:'Job Status could not fetch this right now. Try again shortly.'})
    })
  })
  server.requestTimeout=20_000
  await new Promise<void>((resolve,reject)=>{
    server.once('error',reject)
    server.listen(port,'127.0.0.1',()=>{server.off('error',reject);resolve()})
  })
  return server
}
