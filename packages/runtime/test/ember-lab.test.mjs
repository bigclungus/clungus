import {test} from 'node:test'
import assert from 'node:assert/strict'
import {once} from 'node:events'
import {createServer} from 'node:http'
import {emberRelays} from '../../../dist/packages/runtime/src/ember-chat.js'

test('only the Lab socket accepts verified subjects, with existing chat controls', async t => {
  const calls = []
  let paused=false
  const db={async query(sql) {
    assert.match(sql,/FROM clungus_control/)
    return {rows:paused ? [{scope:'global',state:'paused'}] : []}
  }}
  const relay=emberRelays(db,'fixture',async(url, options)=>{
    calls.push({url,options})
    if(url.endsWith('/models'))return Response.json({data:[{id:'demo'}]})
    return new Response('data: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}})
  })
  const subject={'x-ember-subject':'a'.repeat(64)}
  async function open(handler) {
    const server=createServer(handler)
    server.listen(0,'127.0.0.1')
    await once(server,'listening')
    t.after(()=>{server.closeAllConnections();server.close()})
    return async (path,headers=subject,payload)=>{
      const res=await fetch('http://127.0.0.1:'+server.address().port+path,{
        headers:{...headers,'content-type':'application/json'},method:payload?'POST':'GET',
        body:JSON.stringify(payload)
      })
      return {status:res.status,text:await res.text()}
    }
  }
  const browser=await open(relay.browser), lab=await open(relay.lab)
  assert.equal((await browser('/models')).status,401)
  assert.equal((await lab('/models',{})).status,401)
  assert.equal((await lab('/models',{'x-ember-subject':'unknown'})).status,401)
  assert.equal((await lab('/models',{...subject,authorization:'Bearer not-for-chat'})).status,401)
  assert.equal((await lab('/disconnect',subject,{})).status,404)
  assert.equal((await lab('/responses',subject,{model:'auto',input:'text',store:true})).status,400)
  paused=true
  assert.equal((await lab('/models')).status,503)
  paused=false
  assert.deepEqual(calls,[])
  assert.deepEqual(JSON.parse((await lab('/models')).text),{data:[{id:'auto'},{id:'demo'}]})
  assert.equal((await lab('/responses',subject,{model:'demo',input:'test'})).text,'data: [DONE]\n\n')
  assert.equal(calls.length,2)
  assert.equal(JSON.parse(calls[1].options.body).store,false)
  for (const {options} of calls) {
    assert.equal(options.headers.authorization,'Bearer fixture')
    assert.equal(options.headers['x-ember-subject'],undefined)
  }
  for(let i=0;i<21;i++)assert.equal((await lab('/models')).status,200)
  assert.equal((await lab('/models')).status,429)
  assert.equal((await lab('/models',{'x-ember-subject':'b'.repeat(64)})).status,200)
})
