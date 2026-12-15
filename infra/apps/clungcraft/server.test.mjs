import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import test from 'node:test'
import { createWatchServer } from './server.mjs'

test('public spectator is read-only and only relays the HUD and stream', async t=>{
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
  const page = await get('/?utm_source=test')
  assert.equal(await page.text(),'index.html')
  assert.match(page.headers.get('content-security-policy'),/media-src 'self' blob:/)
  assert.equal(await (await get('/watch.js?v=123')).text(),'watch.js')
  for (const path of ['/api/watch/session','/api/watch/state?debug=1','/api/jobs','/api/watch/live/not.ts',
    '/start','/watch.sock','/state','/server.mjs','/api/watch/live/1.ts/extra','/api/watch/live/%2F123.ts'])
    assert.equal((await get(path)).status,404)
  for (const method of ['POST','DELETE','PUT']) assert.equal((await get('/api/watch/state',method)).status,405)
  const segment = await get('/api/watch/live/123.ts')
  assert.equal(segment.headers.get('set-cookie'),null)
  assert.match(segment.headers.get('cache-control'),/max-age=15/)
  assert.equal(await segment.text(),'123')
  assert.equal(await (await get('/api/watch/state','HEAD')).text(),'')
  assert.equal(await (await get('/api/watch/live/index.m3u8')).text(),'123')
  assert.deepEqual(requests,[['GET','/live/123.ts'],['HEAD','/state'],['GET','/live/index.m3u8']].map(row=>[...row,undefined,undefined]))
  await new Promise(resolve=>feed.close(resolve))
  assert.equal((await get('/api/watch/state')).status,503)
  assert.equal((await get('/')).status,200)
})
