import assert from 'node:assert/strict'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import test from 'node:test'
import { createWatchServer } from './server.mjs'

test('public spectator keeps votes local and only relays the HUD and stream', async t=>{
  const dir = await mkdtemp('/tmp/clungcraft-app-')
  const socket = dir+'/feed.sock'
  const requests = []
  const feed = createServer((req,res)=>{
    requests.push([req.method,req.url,req.headers.authorization,req.headers.cookie])
    res.writeHead(200,{'Content-Type':'video/mp2t','Content-Length':3,'Set-Cookie':'origin=private','Cache-Control':'public, max-age=15'}).end('123')
  }).listen(socket)
  await once(feed,'listening')
  for (const name of ['index.html','watch.css','watch.js']) await writeFile(dir+'/'+name,name)
  const app = (await createWatchServer(dir,socket)).listen(0,'127.0.0.1')
  t.after(async ()=>{
    await Promise.all([app,feed].map(server=>new Promise(resolve=>server.close(resolve))))
    await rm(dir,{recursive:true,force:true})
  })
  await once(app,'listening')
  const get = (path,method='GET')=>fetch('http://127.0.0.1:'+app.address().port+path,
    {method,headers:{Authorization:'private',Cookie:'test=private'}})
  const history='/api/watch/deaths'
  assert.deepEqual(await (await get(history)).json(),{total:0,entries:[]})
  assert.equal((await get(history,'POST')).status,405)
  await mkdir(dir+'/deaths')
  await writeFile(dir+'/deaths/log.json',JSON.stringify({total:2,rows:[
    {id:'private',at:100,turn:538,cause:'lava',pos:[1,2,3]}, {at:10,turn:3,cause:'untrusted text'}
  ]}))
  assert.deepEqual(await (await get(history)).json(),{total:2,entries:[
    {at:100,turn:538,cause:'lava'}, {at:10,turn:3,cause:'unknown'}
  ]})
  await writeFile(dir+'/deaths/log.json','{')
  assert.equal((await get(history)).status,503)
  const page = await get('/?utm_source=test')
  assert.equal(await page.text(),'index.html')
  assert.match(page.headers.get('content-security-policy'),/media-src 'self' blob:/)
  const poll = await get('/api/watch/votes')
  assert.equal(poll.headers.get('cache-control'),'no-store')
  const {canSuggest,round} = await poll.json()
  assert.equal(canSuggest,false)
  const ballots = 'http://127.0.0.1:'+app.address().port+'/api/watch/votes'
  const headers = {'X-Viewer-Id':randomUUID(),'Content-Type':'application/json'}
  const body = JSON.stringify({round,text:'Build a hillside cabin'})
  assert.equal((await fetch(ballots,{method:'POST',headers,body})).status,403)
  headers.Origin = 'https://apps.clung.us'
  const vote = await fetch(ballots,{method:'POST',headers,body})
  assert.equal(vote.status,200)
  const accepted = await vote.json()
  assert.equal(accepted.suggestions[0].votes,1)
  assert.equal((await (await fetch(ballots,{headers})).json()).mine,accepted.mine)
  assert.equal((await fetch(ballots,{method:'POST',headers,body:'x'.repeat(2000)})).status,400)
  assert.equal((await get('/api/watch/votes','DELETE')).status,405)
  assert.equal((await get('/api/watch/votes?debug=1')).status,404)
  assert.equal(await (await get('/watch.js?v=123')).text(),'watch.js')
  for (const path of ['/api/watch/session','/api/watch/state?debug=1','/api/jobs','/api/watch/live/not.ts',
    '/start','/watch.sock','/state','/server.mjs','/api/watch/live/1.ts/extra','/api/watch/live/%2F123.ts'])
    assert.equal((await get(path)).status,404)
  for (const method of ['POST','DELETE','PUT']) assert.equal((await get('/api/watch/state',method)).status,405)
  const questions = ballots.replace('/votes','/questions')
  const ask = {method:'POST',headers,body:JSON.stringify({text:'Why did you turn?'})}
  assert.equal((await fetch(questions)).status,405)
  assert.equal((await fetch(questions,ask)).status,200)
  const busy = await fetch(questions,ask)
  assert.equal(busy.status,429)
  assert.ok(Number(busy.headers.get('retry-after')) > 0)
  assert.equal((await get('/api/watch/planner','POST')).status,405)
  assert.equal((await get('/api/watch/planner?extra=true')).status,404)
  assert.equal((await get('/api/watch/planner')).status,200)
  const segment = await get('/api/watch/live/123.ts')
  assert.equal(segment.headers.get('set-cookie'),null)
  assert.match(segment.headers.get('cache-control'),/max-age=15/)
  assert.equal(await segment.text(),'123')
  assert.equal(await (await get('/api/watch/state','HEAD')).text(),'')
  assert.equal(await (await get('/api/watch/live/index.m3u8')).text(),'123')
  assert.deepEqual(requests,[['GET','/planner'],['GET','/live/123.ts'],['HEAD','/state'],['GET','/live/index.m3u8']].map(row=>[...row,undefined,undefined]))
  await new Promise(resolve=>feed.close(resolve))
  assert.equal((await get('/api/watch/state')).status,503)
  assert.equal((await get('/')).status,200)
})

test('unavailable voting storage does not prevent serving the viewer',async t=>{
  const dir = await mkdtemp('/tmp/clungcraft-view-')
  for (const name of ['index.html','watch.css','watch.js']) await writeFile(dir+'/'+name,name)
  const app = (await createWatchServer(dir,dir+'/missing/watch.sock')).listen(0,'127.0.0.1')
  await once(app,'listening')
  t.after(async()=>{
    await new Promise(resolve=>app.close(resolve))
    await rm(dir,{recursive:true,force:true})
  })
  const url = 'http://127.0.0.1:'+app.address().port
  const poll = await fetch(url+'/api/watch/votes')
  assert.equal(poll.status,503)
  assert.deepEqual(Object.keys(await poll.json()),['error'])
  assert.equal((await fetch(url+'/healthz')).status,204)
  assert.equal(await (await fetch(url+'/')).text(),'index.html')
})
