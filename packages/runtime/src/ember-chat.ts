import { createHash, randomBytes } from 'node:crypto'
import { lstat, unlink } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { Pool } from 'pg'
import { assertAllowed } from '../../operator/src/control.js'

// The authenticated dashboard issues short-lived, chat-only grants. The worker
// holds the RelayPool credential. Only grant hashes ever cross through Postgres.
const hash = (s:string) => createHash('sha256').update(s).digest('hex')
const sockets = {
  browser: '/var/lib/clungus/apps/data/ember/chat.sock',
  lab: '/var/lib/clungus/apps/data/ember-lab/chat.sock',
}
const service = 'http://127.0.0.1:11458/v1'
const app = 'https://apps.clung.us'

export async function emberLogin(req:IncomingMessage, res:ServerResponse, url:URL, origin:string, db:Pool) {
  // Called only after dashboardAccess has verified the Cloudflare Access JWT.
  const token = String(req.headers['cf-access-jwt-assertion'])
  const {sub,exp} = JSON.parse(Buffer.from(token.split('.')[1],'base64url').toString())
  const challenge = url.searchParams.get('challenge') ?? ''
  res.setHeader('cache-control','private, no-store')
  res.setHeader('content-type','text/plain; charset=utf-8')
  res.setHeader('content-security-policy',"default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'self' https://apps.clung.us")
  if (!/^[0-9a-f]{64}$/.test(challenge)) return res.writeHead(400).end('Start sign-in from Ember IDE.')
  if (req.method === 'GET') {
    // The dashboard's no-referrer policy also nulls Origin on form POSTs.
    // Send only the origin, never the challenge. The 303 retains no-referrer.
    res.setHeader('referrer-policy','strict-origin')
    res.writeHead(200,{'content-type':'text/html; charset=utf-8'})
    return res.end(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Ember chat</title>
      <style>body{color-scheme:dark;background:#13161d;color:#e1e6f0;font:16px/1.55 system-ui;margin:14vh auto;padding:24px;max-width:420px}button{font:inherit;background:#ff9366;color:#27170f;border:none;border-radius:9px;font-weight:bold;padding:12px 20px}</style>
      <h2>Connect Ember chat?</h2><p>Allow the Ember IDE tab you opened to use RelayPool for up to one hour. Prompts and shared code go to the selected model.</p><p>Only continue if you started this sign-in in Ember.</p>
      <form method="post"><button>Connect Ember chat</button></form>`)
  }
  if (req.method !== 'POST' || req.headers.origin !== origin)
    return res.writeHead(403).end('Could not verify this request. Start sign-in again from Ember IDE.')
  const code = randomBytes(32).toString('hex')
  await db.query('DELETE FROM ember_chat_sessions WHERE expires <= now()')
  await db.query(`INSERT INTO ember_chat_sessions (ticket,account,expires)
    VALUES ($1,$2,least(to_timestamp($3),now()+interval '1 hour'))`,
    [hash(challenge + code), hash(sub), exp])
  res.writeHead(303,{location:app+'/ember/connected#'+challenge+'.'+code}).end()
}

const modelID = /^[A-Za-z0-9][\w./:+-]{0,159}$/
const methods = new Set(['reference','read','search','check','propose'])
const efforts = ['none','low','medium','high','xhigh']
function validModel(id:unknown): id is string {
  return typeof id==='string' && modelID.test(id) && !/^pool:/i.test(id)
}
function validPrompt(p:any) {
  if (!p || !validModel(p.model) ||
    !Array.isArray(p.messages) || !p.messages.length || p.messages.length > 80 ||
    !p.messages.every((m:any)=>m && ['user','system','assistant','tool'].includes(m.role) && typeof m.content==='string') ||
    (p.reasoning_effort && !efforts.includes(p.reasoning_effort))) return false
  return !p.tools || (Array.isArray(p.tools) && p.tools.length<=5 &&
    p.tools.every((t:any)=>t?.type==='function' && methods.has(t.function?.name)))
}

// A chat ticket permits inference over a supplied transcript. It grants no
// access to stored responses, remote files or tools running on the provider.
function only(value:unknown, ...keys:string[]) {
  return !!value && typeof value==='object' && !Array.isArray(value) &&
    Object.keys(value).every(k=>keys.includes(k))
}
function localSchema(value:unknown, depth=0): boolean {
  if (depth>16) return false
  if (!value || typeof value!=='object') return true
  return Object.entries(value).every(([key,child])=>{
    if (['$ref','$dynamicRef','$recursiveRef','$id','$schema'].includes(key))
      return typeof child==='string' && child.startsWith('#')
    return localSchema(child,depth+1)
  })
}
function responseTool(tool:any) {
  return only(tool,'type','name','parameters','description','strict') &&
    tool.type==='function' && methods.has(tool.name) &&
    (tool.description===undefined || typeof tool.description==='string') &&
    (tool.strict===undefined || typeof tool.strict==='boolean') &&
    tool.parameters?.type==='object' && localSchema(tool.parameters)
}
function itemID(value:unknown) {
  return typeof value==='string' && /^[A-Za-z0-9_-]{1,256}$/.test(value)
}
function responseMessage(item:any) {
  const output = item.role==='assistant'
  if (output) {
    if (!only(item,'type','role','id','status','phase','content') ||
      (item.id!==undefined && !itemID(item.id)) ||
      (item.status!==undefined && item.status!=='completed') ||
      (item.phase!==undefined && !['commentary','final_answer'].includes(item.phase))) return false
  } else if (!only(item,'type','role','content') || !['user','system','developer'].includes(item.role)) return false
  return typeof item.content==='string' ||
    (Array.isArray(item.content) && item.content.length>0 && item.content.length<=80 &&
      item.content.every((part:any)=>typeof part?.text==='string' && (output
        ? only(part,'type','text','annotations') && part.type==='output_text' &&
          (part.annotations===undefined || (Array.isArray(part.annotations) && !part.annotations.length))
        : only(part,'type','text') && part.type==='input_text')))
}
function responseInput(input:any) {
  if (typeof input==='string') return input.length>0
  if (!Array.isArray(input) || !input.length || input.length>80) return false
  const calls = new Set<string>(), pending = new Set<string>()
  for (const item of input) {
    if (!item || typeof item!=='object') return false
    switch (item.type) {
      case undefined:
      case 'message':
        if (!responseMessage(item)) return false
        break
      case 'reasoning':
        if (!only(item,'type','id','status','encrypted_content','summary') || !itemID(item.id) ||
          (item.status!==undefined && item.status!=='completed') ||
          typeof item.encrypted_content!=='string' || !item.encrypted_content ||
          !Array.isArray(item.summary) || item.summary.length>80 ||
          !item.summary.every((part:any)=>only(part,'type','text') &&
            part.type==='summary_text' && typeof part.text==='string')) return false
        break
      case 'function_call':
        if (!only(item,'type','id','status','name','arguments','call_id') || !methods.has(item.name) ||
          (item.id!=null && !itemID(item.id)) || (item.status!==undefined && item.status!=='completed') ||
          !itemID(item.call_id) || calls.has(item.call_id) || typeof item.arguments!=='string') return false
        calls.add(item.call_id)
        pending.add(item.call_id)
        break
      case 'function_call_output':
        if (!only(item,'type','call_id','output') || typeof item.output!=='string' ||
          !pending.delete(item.call_id)) return false
        break
      default: return false
    }
  }
  return !pending.size
}
function validResponses(p:any) {
  return only(p,'model','input','instructions','stream','store','max_output_tokens','include','reasoning','tools') &&
    validModel(p.model) && responseInput(p.input) &&
    (p.instructions===undefined || typeof p.instructions==='string') &&
    (p.store===undefined || p.store===false) && (p.stream===undefined || p.stream===true) &&
    (p.include===undefined || (Array.isArray(p.include) && p.include.length===1 &&
      p.include[0]==='reasoning.encrypted_content')) &&
    (p.reasoning===undefined || (only(p.reasoning,'effort','summary') &&
      efforts.includes(p.reasoning.effort) && (p.reasoning.summary===undefined || p.reasoning.summary==='auto'))) &&
    (p.tools===undefined || (Array.isArray(p.tools) && p.tools.length<=methods.size &&
      p.tools.every(responseTool) && new Set(p.tools.map((t:any)=>t.name)).size===p.tools.length))
}

export function emberRelay(db:Pool, key:string, send:typeof fetch=fetch) {
  return emberRelays(db,key,send).browser
}

// Only the Lab app has its dedicated socket mounted. It authenticates the
// desktop session and supplies the account digest, never the bearer. The web
// app and previous desktop versions only have the ticket-based listener.
export function emberRelays(db:Pool, key:string, send:typeof fetch=fetch) {
  const active = new Set<string>()
  const rates = new Map<string,{until:number,count:number}>()
  let models:string[] = [], refreshAt=0
  const dispatch = async (req:IncomingMessage,res:ServerResponse,lab:boolean) => {
    const fail=(status:number)=>{if(res.headersSent) res.destroy(); else res.writeHead(status).end()}
    res.setHeader('cache-control','private, no-store, no-transform')
    const match = /^Bearer ([a-f0-9]{64})\.([a-f0-9]{64})$/.exec(req.headers.authorization??'')
    const subject = req.headers['x-ember-subject']
    if (lab) {
      if (req.headers.authorization !== undefined || typeof subject !== 'string' || !/^[a-f0-9]{64}$/.test(subject)) return fail(401)
    } else if (!match) return fail(401)
    const path=req.url
    const list = req.method==='GET' && path==='/models'
    const revoke = !lab && req.method==='POST' && path==='/disconnect'
    const responses = req.method==='POST' && path==='/responses'
    if (!list && !revoke && !responses && !(req.method==='POST' && path==='/chat/completions')) return fail(404)
    const controller=new AbortController()
    res.on('close',()=>controller.abort())
    const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(175_000)])
    const headers={authorization:'Bearer '+key,'content-type':'application/json'}
    try {
      let user:string
      if (lab && typeof subject==='string') {
        user='lab:'+subject
      } else {
        if(!match) return fail(401)
        const ticket=hash(hash(match[1])+match[2])
        if(revoke) {
          await db.query('DELETE FROM ember_chat_sessions WHERE ticket=$1',[ticket])
          return res.writeHead(204).end()
        }
        const {rows}=await db.query('SELECT account FROM ember_chat_sessions WHERE ticket=$1 AND expires > now()',[ticket])
        user=rows[0]?.account
        if(!user) return fail(401)
      }
      await assertAllowed(db,'ember-chat')
      const now=Date.now()
      for(const [k,v] of rates) if(v.until<=now) rates.delete(k)
      const rate=rates.get(user)??{until:now+60_000,count:0}
      rates.set(user,rate)
      if(++rate.count>24 || active.has(user) || active.size>=2) return fail(429)
      if(list){
        if(now>=refreshAt){
          const r=await send(service+'/models',{headers,redirect:'error',signal:AbortSignal.any([signal,AbortSignal.timeout(9000)])})
          if(!r.ok) {await r.body?.cancel();return fail(503)}
          const result=await r.json() as {data:{id:string}[]}
          models=result.data.map(m=>m.id).filter(validModel)
          refreshAt=now+60_000
        }
        res.writeHead(200,{'content-type':'application/json'})
        return res.end(JSON.stringify({data:[...new Set(['auto',...models])].map(id=>({id}))}))
      }
      if(!req.headers['content-type']?.startsWith('application/json'))return fail(415)
      const chunks:Buffer[]=[]
      let size=0
      for await(const chunk of req){
        size+=chunk.length
        if(size>140000) return fail(413)
        chunks.push(chunk)
      }
      let p
      try{ p=JSON.parse(Buffer.concat(chunks).toString()) }catch{return fail(400)}
      if(!(responses ? validResponses(p) : validPrompt(p)))return fail(400)
      if(active.has(user)||active.size>=2)return fail(429)
      active.add(user)
      try {
        const model=p.model==='auto'?'auto':'pool:auto:'+p.model
        const body=JSON.stringify(responses ? {
          model,input:p.input,instructions:p.instructions,tools:p.tools,reasoning:p.reasoning,
          stream:true,store:false,max_output_tokens:4096,include:['reasoning.encrypted_content']
        } : {model,
          messages:p.messages.map((m:any)=>({role:m.role,content:m.content,tool_calls:m.tool_calls,tool_call_id:m.tool_call_id})),
          max_tokens:4096,stream:true,reasoning_effort:p.reasoning_effort||undefined,tools:p.tools||undefined})
        const r=await send(service+(responses?'/responses':'/chat/completions'),{method:'POST',headers,body,signal,redirect:'error'})
        if(!r.ok || !r.body){await r.body?.cancel();return fail([400,429].includes(r.status)?r.status:502)}
        const stream=r.headers.get('content-type')?.includes('text/event-stream')
        res.writeHead(200,{'content-type':stream?'text/event-stream':'application/json','x-accel-buffering':'no'})
        await pipeline(Readable.fromWeb(r.body as import('node:stream/web').ReadableStream),res,{signal})
      } finally {active.delete(user)}
    } catch {fail(503)}
  }
  return {
    browser: (req:IncomingMessage,res:ServerResponse)=>dispatch(req,res,false),
    lab: (req:IncomingMessage,res:ServerResponse)=>dispatch(req,res,true)
  }
}

export async function startEmberRelay(db:Pool,signal:AbortSignal){
  const key=process.env.RELAYPOOL_API_KEY
  if(!key || signal.aborted)return
  await db.query('CREATE TABLE IF NOT EXISTS ember_chat_sessions(ticket text PRIMARY KEY,account text NOT NULL,expires timestamptz NOT NULL)')
  const listeners=emberRelays(db,key)
  for (const name of ['browser','lab'] as const) {
    const socket=sockets[name]
    const existing=await lstat(socket).catch(()=>null)
    if(existing?.isSocket())await unlink(socket)
    const server=createServer({requestTimeout:20000},listeners[name])
    server.maxConnections=24
    server.on('error',()=>console.warn('Ember chat listener unavailable:',name))
    if(signal.aborted)return
    server.listen({path:socket,signal})
  }
  const response=await fetch(service+'/models',{headers:{authorization:'Bearer '+key},redirect:'error',signal:AbortSignal.any([signal,AbortSignal.timeout(9000)])})
  const ok=response.ok && Array.isArray((await response.json() as {data:unknown}).data)
  if(!response.ok)await response.body?.cancel()
  console.info(ok?'Ember chat model catalog ready.':'Ember chat model catalog unavailable.')
}
