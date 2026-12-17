import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, ServerResponse } from 'node:http'
import { createPublicFeed, publicPlanner } from '../../../dist/packages/runtime/src/public-clungcraft-feed.js'

const origin = 'http://127.0.0.1:8766'
const playlist = '#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1.00,\n123.ts\n'
const state = {
  version:1, seq:2, runId:'internal', at:'2026-12-17T18:00:00.000Z',
  speedrun:{startedAt:Date.parse('2026-12-17T17:59:00Z'),deathKey:'private',splits:{wood:Date.parse('2026-12-17T17:59:00Z'),diamond:Date.parse('2026-12-17T18:00:00Z'),nether:1,dragon:'bad',custom:Date.parse('2026-12-17T18:00:00Z')}}, goal:'Find the coast', world:{hp:20,pos:[1,2,3],held:'stone_pickaxe',
    inventory:{cobblestone:141,stone_pickaxe:1,slot:{internal:'secret'},'bad id':2,dirt:-1,planks:0.5}},
  viewer:{endedAt:1234,status:'active',text:'untrusted',private:'secret'},
  checklist:[{label:'Sail west',status:'active',private:'secret'}],
  actions:[{label:'Walk',command:'internal',status:'running'}], recent:[],
}

async function listen(t,handler) {
  const server = createServer(handler).listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>server.close())
  return 'http://127.0.0.1:' + server.address().port
}

async function serve(feed,url,method='GET') {
  const res = new ServerResponse({method})
  await feed({url,method},res)
  return res
}

test('public requests have exact targets, no dashboard paths, no query strings and no write methods',async t=>{
  for (const url of ['http://example.org:8766','https://127.0.0.1:8766','http://user@127.0.0.1:8766',
    'http://127.0.0.1',origin+'/camera',origin+'/?x=1',origin+'/#anything']) {
    assert.throws(()=>createPublicFeed(url),/loopback/)
  }
  const feed = createPublicFeed(origin)
  const calls = t.mock.method(globalThis,'fetch',async()=>new Response('unexpected'))
  for (const path of ['/','/api/jobs','/control','/health','/events','/state?','/state?key=secret',
    '/state/','//state','/live/../state','/live/%2e%2e/state','/live/123.ts?x=1','/live/index.m3u8#x',
    '/live/not-a-number.ts','/live/123456789012345678901.ts','/live/0.ts/','/live/%31.ts',origin+'/state']) {
    assert.equal((await serve(feed,path)).statusCode,404,path)
  }
  for (const method of ['POST','PUT','PATCH','DELETE','OPTIONS']) {
    const res = await serve(feed,'/state',method)
    assert.equal(res.statusCode,405)
    assert.equal(res.getHeader('allow'),'GET, HEAD')
  }
  assert.equal(calls.mock.callCount(),0)
})

test('HTTP responses expose only the HUD projection and media, without credentials or redirects',async t=>{
  const hits = []
  const upstream = await listen(t,(req,res)=>{
    hits.push({path:req.url,headers:req.headers})
    res.setHeader('set-cookie','private=1')
    if (req.url === '/state') return res.end(JSON.stringify(state))
    if (req.url === '/live/index.m3u8') return res.end(playlist)
    if (req.url === '/live/123.ts') return res.end(Buffer.from([0x47,0x40,0xff]))
    res.writeHead(302,{location:'/state'}).end('private')
  })
  const base = await listen(t,createPublicFeed(upstream))
  const headers = {cookie:'a=b',authorization:'Bearer secret','x-forwarded-for':'1.2.3.4','x-private':'secret'}
  const view = await fetch(base+'/state',{headers})
  assert.equal(view.headers.get('set-cookie'),null)
  assert.equal(view.headers.get('cache-control'),'no-store')
  assert.equal(view.headers.get('content-type'),'application/json')
  assert.deepEqual(await view.json(),{
    version:1, seq:2, at:state.at, goal:state.goal,
    speedrun:{startedAt:state.speedrun.startedAt,fromDeath:false,splits:{wood:state.speedrun.splits.wood,diamond:state.speedrun.splits.diamond}}, world:{hp:20,held:'stone_pickaxe',inventory:{cobblestone:141,stone_pickaxe:1}}, recent:[],
    viewer:{endedAt:1234,status:'active'},
    checklist:[{label:'Sail west',status:'active'}], actions:[{label:'Walk',status:'running'}],
  })
  const head = await fetch(base+'/state',{method:'HEAD'})
  assert.equal(head.headers.get('content-length'),view.headers.get('content-length'))
  assert.equal(await head.text(),'')
  const list = await fetch(base+'/live/index.m3u8')
  assert.equal(list.headers.get('cache-control'),'no-store')
  assert.equal(await list.text(),playlist)
  const media = await fetch(base+'/live/123.ts')
  assert.equal(media.headers.get('content-type'),'video/mp2t')
  assert.match(media.headers.get('cache-control'),/immutable/)
  assert.deepEqual([...new Uint8Array(await media.arrayBuffer())],[0x47,0x40,0xff])
  const redirect = await fetch(base+'/live/124.ts')
  assert.equal(redirect.status,503)
  assert.equal(redirect.headers.get('cache-control'),'no-store')
  assert.equal(await redirect.text(),'')
  assert.equal(hits.at(-1).path,'/live/124.ts')
  for (const hit of hits) for (const name of Object.keys(headers)) assert.equal(hit.headers[name],undefined)
})

test('concurrent GET and HEAD share reads, distinct misses are bounded and live samples expire before the next poll',async t=>{
  let now = 0
  t.mock.method(performance,'now',()=>now)
  const feed = createPublicFeed(origin)
  const gate = Promise.withResolvers()
  const calls = t.mock.method(globalThis,'fetch',async url=>{
    await gate.promise
    return url.pathname === '/state' ? Response.json(state)
      : new Response(url.pathname.endsWith('.ts') ? 'segment' : playlist)
  })
  const paths = [...Array.from({length:6},(_,i)=>'/live/'+i+'.ts'),'/state','/live/index.m3u8']
  const pending = paths.flatMap(path=>[serve(feed,path),serve(feed,path,'HEAD')])
  assert.equal((await serve(feed,'/live/7.ts')).statusCode,503)
  assert.equal(calls.mock.callCount(),paths.length)
  gate.resolve()
  for (const res of await Promise.all(pending)) assert.equal(res.statusCode,200)
  now += 50
  for (const path of paths) assert.equal((await serve(feed,path)).statusCode,200)
  assert.equal(calls.mock.callCount(),paths.length)
  now += 150
  for (const path of paths) assert.equal((await serve(feed,path)).statusCode,200)
  assert.equal(calls.mock.callCount(),paths.length+2)
})

test('rejected, empty, partial and oversized responses cannot poison the next request',async t=>{
  const feed = createPublicFeed(origin)
  let response
  t.mock.method(globalThis,'fetch',async()=>response)
  for (const [path,bad] of [
    ['/state',Response.json({version:1,internal:'private'})],
    ['/live/index.m3u8',new Response(playlist+'#EXT-X-KEY:URI="secret"')],
    ['/live/index.m3u8',new Response(playlist+'https://example.org/234.ts')],
    ['/live/1.ts',new Response('error',{status:503})],
    ['/live/1.ts',new Response('partial',{status:206})],
    ['/live/1.ts',new Response('')],
    ['/live/1.ts',new Response('x',{headers:{'content-length':'9000000'}})],
    ['/live/1.ts',new Response(new Uint8Array(8*1024*1024+1))],
  ]) {
    response = bad
    const res = await serve(feed,path)
    assert.equal(res.statusCode,503)
    assert.equal(res.getHeader('cache-control'),'no-store')
  }
  response = new Response('recovered')
  assert.equal((await serve(feed,'/live/1.ts')).statusCode,200)
})

test('recent segment cache has count, byte and age bounds',async t=>{
  let now = 0
  t.mock.method(performance,'now',()=>now)
  const hits = []
  t.mock.method(globalThis,'fetch',async url=>{
    hits.push(url.pathname)
    return new Response(new Uint8Array(url.pathname.startsWith('/live/9') ? 5*1024*1024 : 1))
  })
  const feed = createPublicFeed(origin)
  for (const id of [1,2,3,4,5,6,7,8,10,1,1,91,92,91,91]) {
    assert.equal((await serve(feed,'/live/'+id+'.ts','HEAD')).statusCode,200)
  }
  now += 16_000
  await serve(feed,'/live/91.ts','HEAD')
  assert.deepEqual(hits,[1,2,3,4,5,6,7,8,10,1,91,92,91,91].map(id=>'/live/'+id+'.ts'))
})

test('public planner projects only recent Qwen traces and answers',()=>{
  const base={turn:7,at:900001}
  const trace={...base,thought:'I need wood.',plan:['Collect wood'],elapsedMs:3100}
  const answer={...base,askedAt:900000,question:'Where?',answer:'Here.'}
  const raw=JSON.stringify([{...trace,prompt:'secret'}, {...answer,viewerId:'secret'},
    {...trace,at:1}, {...answer,at:999999}, {turn:8,at:900001,raw:'secret'}])
  assert.deepEqual(publicPlanner(raw,900002),[trace,answer])
})

test('public player slots are bounded and strip private data',async t=>{
  const tool={slot:36,name:'stone_axe',count:1,max:131,durability:71}
  const loadout={selected:0,level:2,progress:0.2,slots:[
    {...tool,nbt:'private'},tool,{...tool,slot:46},{...tool,slot:2,count:0},{...tool,slot:5,name:'<html>'},null,
    {slot:45,name:'shield',count:1,max:100,durability:200},
  ]}
  const upstream=await listen(t,(req,res)=>res.end(JSON.stringify({...state,world:{loadout}})))
  const url=await listen(t,createPublicFeed(upstream))
  const view=await (await fetch(url+'/state')).json()
  assert.deepEqual(view.world.loadout,{selected:0,level:2,progress:0.2,slots:[tool,{slot:45,name:'shield',count:1}]})
})
