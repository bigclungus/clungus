import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Readable } from 'node:stream'
import test from 'node:test'
import { createVotes, suggestionText } from './votes.mjs'

const nothing = {id:'nothing',text:'Do nothing',votes:0}
const start = 1_800_000_000_000
const alice = randomUUID(), bob = randomUUID(), ip = '192.0.2.12'
const json = {origin:'https://apps.clung.us','content-type':'application/json'}

function setup(t) {
  t.mock.timers.enable({apis:['Date','setInterval'],now:start})
  const dir = mkdtempSync(join(tmpdir(),'clungcraft-votes-'))
  const target = join(dir,'steer.json')
  const apps = new Set()
  t.after(()=>{
    for (const app of apps) app.close()
    rmSync(dir,{recursive:true,force:true})
  })
  function open() {
    const app = createVotes(dir)
    apps.add(app)
    async function send(viewer,data,status=200,headers={},question=false) {
      const post = data !== undefined
      const req = Readable.from(post ? [Buffer.from(typeof data === 'string' ? data : JSON.stringify(data))] : [])
      req.method = post ? 'POST' : 'GET'
      req.headers = {...(post && json),'x-viewer-id':viewer,...headers}
      let body,code
      await app.handle(req,{
        setHeader() {},
        writeHead(value) { code=value; return this },
        end(message) { body=JSON.parse(message) },
      },question)
      assert.equal(code,status,JSON.stringify(body))
      if (status !== 200) assert.deepEqual(Object.keys(body),['error'])
      return body
    }
    return {send,close(){apps.delete(app);app.close()}}
  }
  return {dir,target,open,tick:ms=>t.mock.timers.tick(ms),winner:()=>JSON.parse(readFileSync(target))}
}

test('suggestions self-vote, votes switch without multiplying and overlapping releases share one poll',async t=>{
  const {dir,open} = setup(t)
  const {send} = open()
  const other = open()
  const {round} = await send()
  assert.deepEqual(await send(),{now:start,round,endsAt:null,minimum:1,suggestions:[nothing],mine:null,canSuggest:false})
  const first = await send(alice,{round,text:'  Find    diamonds  '},200,{'cf-connecting-ip':ip})
  assert.equal(first.endsAt,start+60_000)
  assert.equal(first.canSuggest,false)
  assert.deepEqual(first.suggestions,[{id:first.mine,text:'Find diamonds',votes:1},nothing])
  await send(alice.toUpperCase(),{round,text:'New idea'},409)
  await other.send(bob,{round,text:'find diamonds'},409)
  const second = await other.send(bob,{round,text:'Build a house'})
  const ballot = {round,id:second.mine}
  const switched = await send(alice,ballot)
  assert.deepEqual(switched.suggestions.map(s=>s.votes),[0,2,0])
  assert.deepEqual(await other.send(alice,ballot),switched)
  assert.deepEqual(await send(alice),switched)
  assert.equal((await send()).mine,null)
  for (const secret of [ip,alice,bob]) {
    assert.equal(JSON.stringify(switched).includes(secret),false)
    assert.equal(readFileSync(join(dir,'votes.sqlite')).includes(secret),false)
  }
})

test('a timer publishes only the unique leader and retains the winner across ties and no quorum',async t=>{
  const {open,tick,target,winner} = setup(t)
  const {send} = open()
  const {round} = await send(alice)
  const {mine:id,endsAt} = await send(alice,{round,text:'Plant trees'})
  await send(bob,{round,id})
  tick(59_999)
  assert.equal(existsSync(target),false)
  tick(1)
  const previous = {id,text:'Plant trees',votes:2,choices:1,endedAt:endsAt,expiresAt:endsAt+300_000}
  assert.deepEqual(winner(),previous) // No one polled at the deadline.
  const next = await send(alice)
  assert.equal(next.mine,null)
  assert.equal(next.endsAt,null)
  assert.equal(next.canSuggest,true)
  assert.notEqual(next.round,round)
  assert.deepEqual(next.previous,previous)
  await send(alice,{round,text:'Replay'},409)
  await send(bob,{round:next.round,id},409)
  for (const author of [alice,bob]) {
    const item = await send(author,{round:next.round,text:author === alice ? 'Sail east' : 'Sail west'})
    await send(randomUUID(),{round:next.round,id:item.mine})
  }
  tick(60_000)
  assert.deepEqual(winner(),previous)
  const solo = await send(alice,{round:(await send()).round,text:'Go fishing'})
  const second = await send(bob,{round:solo.round,text:'Build a tower'})
  assert.equal(second.minimum,2)
  await send(bob,{round:solo.round,id:nothing.id})
  tick(60_000)
  assert.deepEqual((await send()).previous,previous)
  tick(previous.expiresAt-Date.now()-1)
  assert.deepEqual(winner(),previous)
  tick(1)
  assert.equal(existsSync(target),false)
  assert.equal('previous' in await send(),false)
})

test('a release change keeps the stored deadline and new rounds run for one minute',async t=>{
  const {dir,open,tick} = setup(t)
  const first = open()
  const {round} = await first.send()
  const {mine:id} = await first.send(alice,{round,text:'Build a bridge'})
  first.close()
  // Simulate a round that still has 90 seconds remaining at the upgrade.
  const db = new DatabaseSync(join(dir,'votes.sqlite'))
  try { db.prepare('UPDATE poll SET endsAt=?').run(start+90_000) } finally { db.close() }
  const {send} = open()
  tick(60_000)
  assert.equal((await send(bob,{round,id})).endsAt,start+90_000)
  tick(30_000)
  const next = await send()
  assert.equal(next.previous.id,id)
  assert.equal((await send(alice,{round:next.round,text:'Find a river'})).endsAt,Date.now()+60_000)
})

test('restart preserves the deadline and never revives a winner that expired during downtime',async t=>{
  const {open,tick,target,winner} = setup(t)
  const first = open()
  const {round} = await first.send()
  const {mine:id,endsAt} = await first.send(alice,{round,text:'Explore a cave'})
  first.close()
  tick(30_000)
  const second = open()
  assert.equal((await second.send(alice)).mine,id)
  assert.equal((await second.send(bob,{round,id})).endsAt,endsAt)
  second.close()
  tick(endsAt-Date.now()+20_000)
  const third = open()
  assert.equal(winner().endedAt,endsAt)
  const next = (await third.send()).round
  const idea = await third.send(bob,{round:next,text:'Build a bridge'})
  await third.send(alice,{round:next,id:idea.mine})
  third.close()
  tick(idea.endsAt-Date.now()+300_000)
  const last = open()
  assert.equal(existsSync(target),false)
  assert.equal('previous' in await last.send(),false)
})

test('failed atomic publication retries the original result with the original expiry',async t=>{
  const {open,tick,target,winner} = setup(t)
  const {send} = open()
  const {round} = await send()
  const {mine:id,endsAt} = await send(alice,{round,text:'Find sheep'})
  await send(bob,{round,id})
  mkdirSync(target)
  tick(60_000)
  await send(undefined,undefined,503)
  rmSync(target,{recursive:true})
  tick(1000)
  assert.deepEqual(winner(),{id,text:'Find sheep',votes:2,choices:1,endedAt:endsAt,expiresAt:endsAt+300_000})
})

test('eight ideas still accept votes, stale submissions fail even before the timer fires',async t=>{
  const {open,winner} = setup(t)
  const {send} = open()
  const {round} = await send()
  for (let i=0;i<8;i++) await send(randomUUID(),{round,text:'Find village '+i})
  const full = await send(alice)
  assert.equal(full.canSuggest,false)
  await send(alice,{round,text:'Build a house'},409)
  const id = full.suggestions[0].id
  await send(alice,{round,id})
  t.mock.timers.setTime(full.endsAt)
  await send(bob,{round,id:full.suggestions[1].id},409)
  assert.equal(winner().id,id)
})

test('strict payload, origin, identity and plain-text validation',async t=>{
  const {send} = setup(t).open()
  const {round} = await send()
  const idea = {round,text:'Find food'}
  for (const origin of [undefined,'null','https://apps.clung.us.example','http://apps.clung.us'])
    await send(alice,idea,403,{origin})
  await send(alice,idea,415,{'content-type':'text/plain'})
  await send(alice,idea,415,{'content-encoding':'gzip'})
  for (const id of [undefined,'anonymous',alice.slice(0,14)+'5'+alice.slice(15)]) await send(id,idea,400)
  for (const data of ['null','{','a'.repeat(1500),{round},{...idea,id:randomUUID()},{...idea,secret:true},
    {round,text:['Go west']},{round,id:'invented'},{round,text:'a'.repeat(101)},{round,text:'kill @e'}])
    await send(randomUUID(),data,400)
  for (const text of ['','/op Clungus',' ／stop','op Clungus','hello\nstop','a\u200bb','a\u2028b',
    'Try example.com','Go to https://example.com','Click <a>','cmd; stop','@everyone','\u0000','hello\u202ebye'])
    assert.equal(suggestionText(text),undefined,text)
  assert.equal(suggestionText('Go to -12, 63, 14!'),'Go to -12, 63, 14!')
  assert.equal((await send()).endsAt,null)
})

test('rate limits apply per viewer and per Cloudflare IP without blocking reads',async t=>{
  const {open,tick} = setup(t)
  const {send} = open()
  const {round} = await send()
  const {mine:id} = await send(alice,{round,text:'Hunt for iron'})
  for (let i=0;i<6;i++) await send(bob,{round,id})
  await send(bob,{round,id},429)
  assert.equal((await send(bob)).mine,id)
  const headers = {'cf-connecting-ip':ip}
  for (let i=0;i<16;i++) await send(randomUUID(),{round,id},200,headers)
  await send(randomUUID(),{round,id},429,headers)
  tick(10_000)
  await send(bob,{round,id},200,headers)
})

test('one real choice passes with a single vote, even after a switch',async t=>{
  const {open,tick,winner} = setup(t)
  const {send} = open()
  const {round} = await send()
  const idle = await send(alice,{round,id:nothing.id})
  assert.equal(idle.endsAt,start+60_000)
  assert.equal(idle.canSuggest,true)
  const solo = await send(alice,{round,text:'Explore'})
  assert.equal(solo.minimum,1)
  assert.deepEqual(solo.suggestions.at(-1),nothing)
  tick(60_000)
  assert.deepEqual(winner(),{id:solo.mine,text:'Explore',votes:1,choices:1,endedAt:solo.endsAt,expiresAt:solo.endsAt+300_000})
})

test('do nothing never publishes and blocks tied or losing ideas',async t=>{
  const {open,tick,target} = setup(t)
  const {send} = open()
  for (const n of [0,1,2,3]) {
    const {round} = await send()
    await send(alice,{round,text:'Do nothing'},409)
    await send(alice,{round,id:nothing.id})
    if (n) {
      const idea = await send(bob,{round,text:'Swim'})
      if (n>=2) {
        await send(randomUUID(),{round,id:idea.mine})
        await send(randomUUID(),{round,id:nothing.id})
      }
      if (n===3) await send(randomUUID(),{round,id:nothing.id})
    }
    tick(60_000)
    assert.equal(existsSync(target),false)
    assert.deepEqual((await send()).suggestions,[nothing])
  }
})

test('questions are a bounded, expiring public mailbox independent of votes',async t=>{
  const {dir,open,tick,target} = setup(t)
  const file = join(dir,'question.json')
  const first = open()
  const ask = (app,data,status=200,headers={})=>app.send(randomUUID(),data,status,headers,true)
  const text = 'How many sticks do you have?'
  for (const data of [{text:'/stop'},{text:'a'.repeat(101)},{text,round:randomUUID()},{text,secret:true}])
    await ask(first,data,400)
  await ask(first,{text},403,{origin:'null'})
  assert.equal(existsSync(file),false)
  const saved = await ask(first,{text})
  assert.deepEqual(saved,{text,askedAt:start,expiresAt:start+300_000})
  assert.deepEqual(JSON.parse(readFileSync(file)),saved)
  const next = open()
  tick(59_999)
  await ask(next,{text:'Another question?'},429)
  assert.deepEqual(JSON.parse(readFileSync(file)),saved)
  tick(1)
  const latest = await ask(next,{text:'Why dig?'})
  assert.deepEqual(JSON.parse(readFileSync(file)),latest)
  assert.equal((await first.send()).endsAt,null)
  tick(300_000)
  assert.equal(existsSync(file),false)
  assert.equal(existsSync(target),false)
})
