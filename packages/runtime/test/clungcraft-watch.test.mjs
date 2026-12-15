import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer, ServerResponse } from 'node:http'
import { once } from 'node:events'
import { watchActivity, watchFeed } from '../../../dist/packages/runtime/src/clungcraft-watch.js'
import { startDashboard } from '../../../dist/packages/runtime/src/job-studio.js'

const applicationId='100000000000000001'
const guildId='100000000000000002'
const userId='100000000000000003'
const channel='100000000000000004'
const other='100000000000000006'
const playlist='#EXTM3U\n#EXT-X-VERSION:6\n#EXT-X-TARGETDURATION:1\n#EXT-X-MEDIA-SEQUENCE:80\n#EXT-X-INDEPENDENT-SEGMENTS\n#EXTINF:1.000000,\n80.ts\n'
const options={db:{},temporal:{schedule:{getHandle:()=>({})}}}
const endpoint=server=>'http://127.0.0.1:'+server.address.port

test('watch proxy is opt-in and pins a fixed loopback origin',()=>{
  assert.equal(watchFeed(),undefined)
  assert.equal(watchFeed({url:'http://127.0.0.1:8766',channelIds:[]}),undefined)
  for(const url of ['http://example.org:8766','http://user@127.0.0.1:8766','https://127.0.0.1:8766',
    'http://127.0.0.1:8766/any','http://127.0.0.1:8766/?foo=1']) {
    assert.throws(()=>watchFeed({url,channelIds:[channel]}),/loopback/)
  }
})

test('Discord outages and expired grants can be retried without reporting a channel denial',async t=>{
  const fetchLocal=globalThis.fetch
  let failedPath,status,checks=0
  t.mock.method(globalThis,'fetch',async url=>{
    const path=new URL(url).pathname
    if(path===failedPath) return Response.json({private:'upstream-only'},{status})
    if(path==='/api/v10/oauth2/token') return Response.json({access_token:'mock-access',expires_in:86400})
    assert.equal(path,'/api/v10/users/@me')
    return Response.json({id:userId})
  })
  const studio=await startDashboard({...options,watch:{
    applicationId,secret:'mock-secret',url:'http://127.0.0.1:8766',channelIds:[channel],
    access:async()=>{checks++;return true},
  }},0)
  t.after(()=>studio.close())
  const signIn=()=>fetchLocal(endpoint(studio)+'/api/watch/session',{
    method:'POST',headers:{'content-type':'application/json',origin:'https://'+applicationId+'.discordsays.com'},
    body:JSON.stringify({channelId:channel,guildId,code:'mock'}),
  })
  for(failedPath of ['/api/v10/oauth2/token','/api/v10/users/@me']) {
    for(status of [429,502,200,401,...(failedPath.endsWith('/token')?[400]:[])]) {
      const response=await signIn()
      assert.equal(response.status,status===401 || status===400 ? 401 : 503)
      assert.match(response.headers.get('cache-control'),/no-store/)
      assert.doesNotMatch(await response.text(),/upstream-only|mock-access|"session"/)
    }
  }
  assert.equal(checks,0)
  failedPath=undefined
  assert.equal((await signIn()).status,200)
  assert.equal(checks,1)
})

test('simultaneous video and HUD requests share a check and cannot outlive the bearer',async t=>{
  let now=0,checks=0
  const permission=Promise.withResolvers()
  t.mock.method(Date,'now',()=>now)
  t.mock.method(globalThis,'fetch',async url=>{
    if(String(url).endsWith('/oauth2/token')) return Response.json({access_token:'test',expires_in:20})
    assert.equal(String(url),'https://discord.com/api/v10/users/@me')
    return Response.json({id:userId})
  })
  const activity=watchActivity({
    applicationId,secret:'mock-secret',url:'http://127.0.0.1:8766',channelIds:[channel],
    access:async()=>++checks===1 || permission.promise,
  })
  const {session}=await activity.signIn({channelId:channel,guildId,code:'mock'})
  now=16000
  const pending=['/state','/live/index.m3u8','/live/80.ts'].map(async path=>{
    const res=new ServerResponse({method:'GET'})
    await activity.serve(path,'Bearer '+session,res)
    return res.statusCode
  })
  assert.equal(checks,2)
  now=21000
  permission.resolve(true)
  assert.deepEqual(await Promise.all(pending),[401,401,401])
})

test('only authorized viewers receive the camera and the display fields of the current mission',async t=>{
  const address='/api/watch/'
  const fetchLocal=globalThis.fetch
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    if(String(url)==='https://discord.com/api/v10/oauth2/token') return Response.json({access_token:'mock-access',expires_in:86400})
    if(String(url)==='https://discord.com/api/v10/users/@me') return Response.json({id:userId})
    return fetchLocal(url,init)
  })
  const hits=[]
  let manifest=playlist
  const upstream=createServer((req,res)=>{
    hits.push({url:req.url,authorization:req.headers.authorization,cookie:req.headers.cookie})
    if(req.url==='/state') return res.end(JSON.stringify({
      version:1,runId:'mission',seq:1,goal:'Make a pickaxe',world:{hp:18,pos:[0,0,0]},
      objective:'  Escape\n the cave ',
      checklist:[{label:'Gather stone',status:'done',command:'private command'},
        {label:'   Reach  daylight',status:'active',details:{private:true}},
        {label:'Secret',status:'private'},null,{label:{private:true},status:'pending'}],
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
  let authorized=true,checks=0,checkError
  const studio=await startDashboard({...options,watch:{
    applicationId,secret:'mock-secret',
    url:endpoint({address:upstream.address()}),channelIds:[channel],
    access:async(id,guild,user)=>{
      checks++
      if(checkError) throw checkError
      assert.equal(user,userId)
      assert.equal(id,channel)
      return guild===guildId && authorized
    },
  }},0)
  t.after(()=>studio.close())
  const base=endpoint(studio)
  const signIn=(channelId,guild=guildId,origin='https://'+applicationId+'.discordsays.com')=>fetchLocal(base+address+'session',{
    method:'POST',headers:{'content-type':'application/json',origin},
    body:JSON.stringify({channelId,guildId:guild,code:'mock'}),
  })
  const get=(path,session,method='GET')=>fetchLocal(base+path,{
    method,headers:{authorization:'Bearer '+session,cookie:'private=1'},
  })
  for (const path of ['state','live/index.m3u8','live/80.ts']) {
    assert.equal((await fetchLocal(base+address+path)).status,401)
  }
  assert.equal((await signIn(other)).status,403)
  assert.equal((await signIn(channel,other)).status,403)
  assert.equal((await signIn(channel,guildId,'https://other.example')).status,403)
  authorized=false
  assert.equal((await signIn(channel)).status,403)
  authorized=true
  const {session}=await (await signIn(channel)).json()
  assert.match(session,/^[\w-]{43}$/)
  for (const path of ['jobs','memories','overview','dreams','trace','control']) {
    assert.equal((await get('/api/'+path,session)).status,404)
    assert.equal((await get('/api/'+path,session,'POST')).status,404)
  }
  assert.equal((await get(address+'state',session,'POST')).status,405)
  assert.equal((await get(address+'state?x=1',session)).status,400)
  for(const path of ['','live/secret.ts','live/%2e%2e%2fstate','live/80.ts/','api/jobs','live/stale.m3u8']) {
    assert.equal((await get(address+path,session)).status,404)
  }
  assert.deepEqual(hits,[])
  const state=await (await get(address+'state',session)).json()
  assert.equal(state.goal,'Make a pickaxe')
  assert.equal(state.objective,'Escape the cave')
  assert.deepEqual(state.checklist,[{label:'Gather stone',status:'done'},{label:'Reach daylight',status:'active'}])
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
  const second=await (await signIn(channel)).json()
  t.mock.method(Date,'now',()=>now+16000)
  const before=hits.length
  checkError=Object.assign(new Error('Discord unavailable'),{status:429})
  assert.equal((await get(address+'state',session)).status,503)
  assert.equal(hits.length,before)
  checkError=undefined
  checks=0
  manifest=playlist
  const resumed=await Promise.all(['state','live/index.m3u8','live/80.ts'].map(path=>get(address+path,session)))
  assert.deepEqual(resumed.map(r=>r.status),[200,200,200])
  assert.equal(checks,1)
  t.mock.method(Date,'now',()=>now+32000)
  authorized=false
  assert.equal((await get(address+'live/80.ts',session)).status,403)
  assert.equal((await get(address+'state',session)).status,401)
  t.mock.method(Date,'now',()=>now+3700000)
  assert.equal((await get(address+'live/80.ts',second.session)).status,401)
})

test('Activity shell is only selected on embedded launches and never relaxes dashboard protections',async t=>{
  const watch={applicationId,secret:'test-only-secret',url:'http://127.0.0.1:8766',channelIds:[channel],access:async()=>false}
  const studio=await startDashboard({...options,watch},0)
  const disabled=await startDashboard(options,0)
  t.after(async()=>{await studio.close();await disabled.close()})
  for(const [server,path] of [[studio,'/'],[studio,'/?preview=1&frame_id=probe'],[disabled,'/?frame_id=probe']]) {
    const res=await fetch(endpoint(server)+path)
    assert.equal(res.headers.get('x-frame-options'),'DENY')
    assert.match(res.headers.get('content-security-policy'),/frame-ancestors 'none'/)
    assert.match(await res.text(),/studio\.js\?v=/)
  }
  assert.equal((await fetch(endpoint(disabled)+'/api/watch/state')).status,404)
  const base=endpoint(studio)
  assert.deepEqual(await (await fetch(base+'/api/config')).json(),{live:false})
  const res=await fetch(base+'/?frame_id=probe')
  assert.equal(res.headers.get('x-frame-options'),null)
  assert.match(res.headers.get('content-security-policy'),/frame-ancestors 'self' https:\/\/discord.com/)
  assert.match(res.headers.get('content-security-policy'),/media-src 'self' blob:/)
  const html=await res.text()
  assert.match(html,new RegExp(applicationId))
  assert.doesNotMatch(html,/test-only-secret|127\.0\.0\.1|studio\.js/)
  const assets=[...html.matchAll(/\.\/(watch\.(?:css|js)\?v=[a-f0-9]{12})/g)]
  assert.equal(assets.length,2)
  for(const [,path] of assets) assert.equal((await fetch(base+'/'+path)).status,200)
})
