import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { watchFeed } from '../../../dist/packages/runtime/src/clungcraft-watch.js'
import { startJobStudio } from '../../../dist/packages/runtime/src/job-studio.js'

const applicationId='100000000000000001'
const guildId='100000000000000002'
const userId='100000000000000003'
const channel='100000000000000004'
const voice='100000000000000005'
const other='100000000000000006'
const playlist='#EXTM3U\n#EXT-X-VERSION:6\n#EXT-X-TARGETDURATION:1\n#EXT-X-MEDIA-SEQUENCE:80\n#EXT-X-INDEPENDENT-SEGMENTS\n#EXTINF:1.000000,\n80.ts\n'
const route=channelId=>({guildId,channelId,parentId:null})
const endpoint=server=>'http://127.0.0.1:'+server.address().port

test('watch proxy is opt-in and pins a fixed loopback origin',()=>{
  assert.equal(watchFeed(),undefined)
  assert.equal(watchFeed({url:'http://127.0.0.1:8766',channelIds:[]}),undefined)
  for(const url of ['http://example.org:8766','http://user@127.0.0.1:8766','https://127.0.0.1:8766',
    'http://127.0.0.1:8766/any','http://127.0.0.1:8766/?foo=1']) {
    assert.throws(()=>watchFeed({url,channelIds:[channel]}),/loopback/)
  }
})

test('only authorized viewers receive the camera and the display fields of the current mission',async t=>{
  const address='/api/watch/'
  const fetchLocal=globalThis.fetch
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    if(String(url)==='https://discord.com/api/v10/oauth2/token') return Response.json({access_token:'mock-access'})
    if(String(url)==='https://discord.com/api/v10/users/@me') return Response.json({id:userId})
    return fetchLocal(url,init)
  })
  const hits=[]
  let manifest=playlist
  const upstream=createServer((req,res)=>{
    hits.push({url:req.url,authorization:req.headers.authorization,cookie:req.headers.cookie})
    if(req.url==='/state') return res.end(JSON.stringify({
      version:1,runId:'mission',seq:1,goal:'Make a pickaxe',world:{hp:18,pos:[0,0,0]},
      recent:[],actions:[{index:0,turn:1,label:'Go to base',command:'go 0 0 0',status:'running'}],
      private:'filtered field',
    }))
    if(req.url==='/live/index.m3u8') return res.end(manifest)
    if(req.url==='/live/80.ts') return res.end(Buffer.from([0x47,0x40,0xff]))
    if(req.url==='/live/81.ts') return res.writeHead(302,{location:'/live/80.ts'}).end()
    res.writeHead(404).end()
  })
  upstream.listen(0,'127.0.0.1')
  await once(upstream,'listening')
  t.after(()=>upstream.close())
  let authorized=true
  const studio=await startJobStudio({
    applicationId,secret:'mock-secret',
    watch:{url:endpoint(upstream),channelIds:[channel,voice]},
    db:{query:async(sql,[room])=>{
      if(!sql.startsWith('SELECT route')) return {rows:[]}
      const id=room.split(':')[1]
      return {rows:id===voice ? [] : [{route:route(id)}]}
    }},
    access:async(r,user)=>{
      assert.equal(user,userId)
      assert.deepEqual(r,route(r.channelId))
      if(authorized) return {writable:false,guildName:'My server',channelName:'Gaming'}
    },
  },0)
  t.after(()=>studio.close())
  const base=endpoint(studio)
  const signIn=channelId=>fetchLocal(base+'/api/session',{
    method:'POST',headers:{'content-type':'application/json',origin:'https://'+applicationId+'.discordsays.com'},
    body:JSON.stringify({channelId,guildId,code:'mock'}),
  })
  const get=(path,session,method='GET')=>fetchLocal(base+path,{
    method,headers:{authorization:'Bearer '+session,cookie:'private=1'},
  })
  assert.equal((await fetchLocal(base+address+'state')).status,401)
  const outsider=await (await signIn(other)).json()
  assert.equal(outsider.canWatch,false)
  assert.equal((await get(address+'state',outsider.session)).status,403)
  authorized=false
  assert.equal((await signIn(voice)).status,403)
  authorized=true
  const spectator=await (await signIn(voice)).json()
  assert.ok(spectator.canWatch && spectator.watchOnly)
  assert.equal((await get('/api/jobs',spectator.session)).status,403)
  const {session,canWatch,watchOnly}=await (await signIn(channel)).json()
  assert.ok(canWatch && !watchOnly)
  assert.equal((await get('/api/jobs',session)).status,200)
  assert.equal((await get(address+'state',session,'POST')).status,405)
  assert.equal((await get(address+'state?x=1',session)).status,400)
  for(const path of ['','live/secret.ts','live/%2e%2e%2fstate','live/80.ts/','api/jobs','live/stale.m3u8']) {
    assert.equal((await get(address+path,session)).status,404)
  }
  assert.deepEqual(hits,[])
  const state=await (await get(address+'state',spectator.session)).json()
  assert.equal(state.goal,'Make a pickaxe')
  assert.equal(state.private,undefined)
  assert.equal(state.actions[0].command,undefined)
  assert.deepEqual(state.world,{hp:18})
  const list=await get(address+'live/index.m3u8',session)
  assert.match(list.headers.get('cache-control'),/no-store/)
  assert.equal(list.headers.get('content-type'),'application/vnd.apple.mpegurl')
  assert.equal(await list.text(),playlist)
  const video=await get(address+'live/80.ts',session)
  assert.equal(video.headers.get('content-type'),'video/mp2t')
  assert.deepEqual([...new Uint8Array(await video.arrayBuffer())],[0x47,0x40,0xff])
  assert.equal((await get(address+'live/81.ts',session)).status,503)
  assert.equal(hits.at(-1).url,'/live/81.ts')
  for (manifest of [playlist+'https://other.example/video.ts',playlist+'#EXT-X-KEY:URI="secret"',playlist+'x'.repeat(66000)]) {
    assert.equal((await get(address+'live/index.m3u8',session)).status,503)
  }
  assert.ok(hits.every(hit=>!hit.authorization && !hit.cookie))
  const now=Date.now()
  t.mock.method(Date,'now',()=>now+16000)
  authorized=false
  assert.equal((await get(address+'live/80.ts',session)).status,403)
  t.mock.method(Date,'now',()=>now+3700000)
  assert.equal((await get(address+'live/80.ts',session)).status,401)
})
