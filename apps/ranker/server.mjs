import http from 'node:http'
import { readFile } from 'node:fs/promises'
import { openDb } from './db.mjs'

const db = openDb()
const owner = process.env.RANK_OWNER?.toLowerCase()
const origin = process.env.RANK_ORIGIN
if (!owner || !origin) throw Error('Configure RANK_OWNER and RANK_ORIGIN')
const inference = 'https://trashcan-ai.tailbf7da9.ts.net/v1'
const endpoint = inference + '/chat/completions'
async function candidateModel() {
  const pin = process.env.RANK_MODEL?.trim()
  if (pin) return pin
  const response = await fetch(inference + '/models', {signal:AbortSignal.timeout(10_000),redirect:'error'})
  if (!response.ok) throw Error('model discovery HTTP ' + response.status)
  const {data} = await response.json()
  if (!Array.isArray(data) || data.length !== 1 || typeof data[0]?.id !== 'string' || !data[0].id.trim()) {
    throw Error('Set RANK_MODEL when trashcan does not advertise exactly one model.')
  }
  return data[0].id
}
const instruction = 'You are Clungus in a Discord group chat. Continue as Clungus, replying to the latest speaker in context. Match the pace of the room. Casual messages can get a few words or just an emoji. Be useful on real questions. Output only the reply, without a speaker label.'
const files = new Map(await Promise.all(['index.html','style.css','app.js'].map(async name =>
  ['/'+(name==='index.html'?'':name), await readFile(new URL('./'+name,import.meta.url))])))
let filling = false, retryAt = 0, failureCount = 0
const failedAt = new Map()
const readyCount = () => db.prepare('SELECT count(*) AS n FROM examples WHERE choice IS NULL AND generated IS NOT NULL').get().n
async function fill(background=false) {
  if (filling || Date.now() < retryAt) return
  filling = true
  try {
    while (background || readyCount() < 4) {
      const r = db.prepare('SELECT id,context FROM examples WHERE generated IS NULL AND choice IS NULL ORDER BY id').all()
        .sort((a,b)=>(failedAt.get(a.id)||0)-(failedAt.get(b.id)||0))[0]
      if (!r) break
      const model = await candidateModel()
      failedAt.set(r.id,Date.now())
      const messages = [{role:'system',content:instruction}, ...JSON.parse(r.context).map(p => ({
        role:p.self?'assistant':'user', content:p.self?p.text:p.name+': '+p.text
      }))]
      const request = { model,messages,temperature:0.85,max_tokens:600,stream:false,chat_template_kwargs:{enable_thinking:false} }
      // The Qwen4 template checks the server's default effort even when thinking is disabled.
      if (model === 'qwen4-35b-a3b') request.reasoning_effort = 'none'
      const res = await fetch(endpoint,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(request),
        signal:AbortSignal.timeout(150_000),redirect:'error'})
      if (!res.ok) throw Error('inference HTTP '+res.status)
      const response = await res.json()
      const answer = response.choices?.[0]
      const text = answer?.message?.content?.trim()
      if (!text || text.includes('<think>') || answer.finish_reason !== 'stop') throw Error('incomplete completion')
      const metadata = {request,endpoint,servedModel:response.model,usage:response.usage,at:new Date().toISOString()}
      db.prepare('UPDATE examples SET generated=?,generation=? WHERE id=? AND generated IS NULL').run(text,JSON.stringify(metadata),r.id)
      failureCount = 0
      failedAt.delete(r.id)
      if (background) break
    }
  } catch(e) {
    failureCount++
    retryAt = Date.now()+Math.min(60_000, 2_000*2**Math.min(failureCount,5))
    console.warn('Candidate preparation will retry:',e.message)
  } finally { filling = false }
}
function state() {
  const {total,reviewed} = db.prepare('SELECT count(*) AS total,count(choice) AS reviewed FROM examples').get()
  const last = db.prepare('SELECT id FROM examples WHERE choice IS NOT NULL ORDER BY voted_at DESC,id DESC LIMIT 1').get()?.id
  const r = db.prepare('SELECT * FROM examples WHERE choice IS NULL AND generated IS NOT NULL ORDER BY id LIMIT 1').get()
  void fill()
  return {total,reviewed,last:last??null,retrying:Date.now()<retryAt,card:r?{
    id:r.id,context:JSON.parse(r.context).map(({time,name,text,self})=>({time,name,text,self})),
    replies:r.original_first?[r.original,r.generated]:[r.generated,r.original]
  }:null}
}
function send(res,status,value,type='application/json') {
  res.writeHead(status, {'Content-Type':type,'Cache-Control':'no-store','X-Content-Type-Options':'nosniff',
    'Referrer-Policy':'no-referrer','Content-Security-Policy':"default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"})
  res.end(type==='application/json'?JSON.stringify(value):value)
}
http.createServer(async (req,res)=>{
  try {
    if (req.headers['tailscale-user-login']?.toLowerCase() !== owner) return send(res,403,{error:'Your Tailscale login is required.'})
    const path = req.url
    if (req.method==='GET' && files.has(path)) return send(res,200,files.get(path),path==='/'?'text/html; charset=utf-8':path==='/app.js'?'text/javascript; charset=utf-8':'text/css; charset=utf-8')
    if (req.method==='GET' && path==='/api/card') return send(res,200,state())
    if (req.method!=='POST' || !['/api/vote','/api/undo'].includes(path)) return send(res,404,{error:'Unknown endpoint.'})
    if (req.headers.origin!==origin || req.headers['content-type']!=='application/json') return send(res,403,{error:'Invalid origin.'})
    const parts=[]
    let n=0
    for await (const chunk of req) { n+=chunk.length; if(n>16_384) return send(res,413,{error:'Reply is too long.'}); parts.push(chunk) }
    let body
    try {body=JSON.parse(Buffer.concat(parts).toString())} catch {return send(res,400,{error:'Invalid JSON.'})}
    if(!Number.isSafeInteger(body?.id)) return send(res,400,{error:'Missing comparison.'})
    let changed
    if(path==='/api/undo') {
      changed=db.prepare('UPDATE examples SET choice=NULL,rewrite=NULL,mode=NULL,voted_at=NULL WHERE id=? AND id=(SELECT id FROM examples WHERE choice IS NOT NULL ORDER BY voted_at DESC,id DESC LIMIT 1)').run(body.id)
    } else {
      const {choice} = body
      if(!['a','b','neither','rewrite','skip'].includes(choice)) return send(res,400,{error:'Invalid choice.'})
      const rewrite=choice==='rewrite' && typeof body.text==='string'?body.text.trim():null
      if(choice==='rewrite' && (!rewrite || rewrite.length>2000 || !['text','reaction'].includes(body.mode))) return send(res,400,{error:'Enter a replacement of up to 2,000 characters.'})
      changed=db.prepare('UPDATE examples SET choice=?,rewrite=?,mode=?,voted_at=? WHERE id=? AND choice IS NULL AND generated IS NOT NULL')
        .run(choice,rewrite,choice==='rewrite'?body.mode:null,Date.now(),body.id)
    }
    return send(res,changed.changes?200:409,state())
  } catch(e) {
    console.error('Ranker request failed:', e.name)
    send(res,500,{error:'Could not save. Reload to see the last saved comparison.'})
  }
}).listen(process.env.RANK_SOCKET || '/run/clungus-ranker/http.sock',()=>{
  console.log('Ranker ready')
  void fill()
  // Prepare the rest between visits, one request at a time on the shared inference host.
  setInterval(()=>void fill(true),30_000).unref()
})

