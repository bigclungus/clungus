// Run against a disposable database. Discord login and HTTP delivery are intercepted.
import assert from 'node:assert/strict'
import { ChannelType, Client, Message, MessagePayload } from 'discord.js'
import { Pool } from 'pg'
import { Store } from '../dist/packages/storage/src/index.js'
import { initControl } from '../dist/packages/operator/src/control.js'
import { dispatchOne } from '../dist/packages/runtime/src/dispatch.js'
import { startDiscord } from '../dist/packages/discord/src/index.js'

const url = process.env.CLUNGUS_SMOKE_DATABASE_URL
assert.ok(url)
const schema = 'replies_' + crypto.randomUUID().replaceAll('-', '')
const scoped = new URL(url)
scoped.searchParams.set('options', '-csearch_path=' + schema)
const admin = new Pool({connectionString:url})
const pool = new Pool({connectionString:scoped.href})
const store = new Store(scoped.href)
const route = {guildId:'123', channelId:'456', parentId:'321'}
const room = 'discord:456'
const sent = []
let adapter, gateway, afterSend, barrier
const bot = {id:'99',bot:true,username:'clungus-fixture'}
const login = Client.prototype.login
try {
  await admin.query('CREATE SCHEMA ' + schema)
  await store.init()
  await initControl(pool)
  Client.prototype.login = async function () {
    gateway = this
    this.user = this.users._add(bot)
    this.channels.cache.set(route.channelId,{
      id:route.channelId,parentId:route.parentId,guildId:route.guildId,type:ChannelType.PublicThread,
      isThread:()=>true,isTextBased:()=>true,_patch(){},
      messages:{cache:new Map(),_add:data=>new Message(this,data)},
    })
    const thread = {id:'456',parent_id:'321',guild_id:'123',type:ChannelType.PublicThread,name:'Progress'}
    let created = false
    this.rest.post = async (url,{body}) => {
      assert.equal(url,'/channels/321/messages/456/threads')
      assert.equal(body.name,thread.name)
      if (created) throw Error('Thread already exists')
      created=true
      return thread
    }
    this.rest.get = async url => { assert.equal(url,'/channels/456'); return thread }
    this.channels.fetch = async id => {
      if (id === '321') return {id,guildId:'123',type:ChannelType.GuildText,isThread:()=>false}
      assert.equal(id, route.channelId)
      return {
        ...route, client:this, isThread:()=>true, isSendable:()=>true, messages:{resolveId:id=>id},
        async send(options) {
          sent.push(MessagePayload.create(this, options).resolveBody().body)
          if (afterSend) await afterSend(sent.at(-1))
          return {id:String(700 + sent.length)}
        },
      }
    }
  }
  adapter = await startDiscord({token:'fixture',channelIds:[route.parentId],onMessage:async()=>{},
    onDelivery:async (route,nonce,id)=>{
      await store.confirmDiscordSend(route,nonce,id)
      if (id==='99000') barrier.resolve()
    }})
  const dispatch = () => dispatchOne(store, null, adapter.send, async()=>{}, 'send')
  const message = {id:'500',route,authorId:'30',authorName:'friend',content:'Question',createdAt:new Date().toISOString()}
  await store.ingest(message)
  assert.equal(await store.resolveReplyTarget(room,{seq:1}), '500')
  assert.equal(await store.resolveReplyTarget(room,{messageId:'500'}), '500')
  assert.equal(await store.resolveReplyTarget('discord:321',{messageId:'500'}), null)
  await Promise.all([1,2].map(()=>store.queueUpdate(room,'turn/1/0','Checking.')))
  assert.ok(await dispatch(), 'update can be delivered before the turn finishes')
  assert.equal(await dispatch(), false)
  const turn = {roomId:room,cursor:1,text:'a'.repeat(2200),replyToId:'500'}
  await store.finishTurn(turn)
  await store.finishTurn(turn)
  while (await dispatch()) {}
  assert.equal(sent.length,3)
  assert.equal(sent[0].content,'Checking.')
  assert.equal(sent[0].message_reference,undefined)
  assert.deepEqual(sent[1].message_reference,{message_id:'500',fail_if_not_exists:true})
  assert.deepEqual(sent[1].allowed_mentions,{parse:[],replied_user:false})
  assert.equal(sent[2].message_reference,undefined)
  assert.equal(sent[1].content + sent[2].content,turn.text)
  assert.equal(await store.resolveReplyTarget(room,{seq:3}), '702')
  const event = await pool.query("SELECT metadata FROM clungus_events WHERE room_id=$1 AND seq=3",[room])
  assert.equal(event.rows[0].metadata.replyToId,'500')
  // A new message arrives during inference. Its history cutoff predates the answer
  // even after delivery. The next turn must keep the prior answer in both states.
  await store.ingest({...message,id:'600',content:'First question'})
  const first = (await store.loadRoom(room)).events[0].seq
  await store.ingest({...message,id:'601',content:'New topic'})
  await store.finishTurn({roomId:room,cursor:first,text:'First answer'})
  for (const state of ['pending','done']) {
    if (state === 'done') assert.ok(await dispatch())
    const next = await store.loadRoom(room)
    assert.deepEqual(next.events.map(e=>e.content),['New topic'])
    assert.equal(next.memory.recent.some(e=>e.content === 'First answer'),false)
    assert.deepEqual(next.priorReplies.at(-1),{throughSeq:first,state,text:'First answer'})
    assert.deepEqual(next.priorReplies.map(r=>r.throughSeq),[1,first])
  }
  // One progress message and one identical final in the same turn share a send,
  // whether the gateway is about to send it, is transmitting it, or already sent it.
  for (const [index, phase] of ['pending','leased','done'].entries()) {
    const id = String(900 + index)
    await store.ingest({...message,id,content:'Status?'})
    const cursor = (await store.loadRoom(room)).events.at(-1).seq
    const before = sent.length
    const text = 'Looking into it.'
    await store.queueUpdate(room,room+'/'+cursor+'/1/0',text)
    let leased
    if (phase === 'done') assert.ok(await dispatch())
    if (phase === 'leased') leased = await store.claim('send')
    const final = {roomId:room,cursor,text:text+'\n',replyToId:id}
    if (leased) {
      await Promise.all([store.finishTurn(final),store.ack(leased,'1010')])
    } else {
      await store.finishTurn(final)
    }
    await store.finishTurn(final)
    while (await dispatch()) {}
    assert.equal(sent.length-before,phase === 'leased' ? 0 : 1)
    if (phase !== 'leased') assert.equal(sent.at(-1).message_reference?.message_id,phase === 'pending' ? id : undefined)
    const rows = await pool.query("SELECT state,reply_to_id FROM clungus_outbox WHERE room_id=$1 AND turn_cursor=$2",[room,cursor])
    assert.deepEqual(rows.rows,[{state:'done',reply_to_id:phase === 'pending' ? id : null}])
  }
  // Repeating an earlier turn's text is legitimate. A legacy background update
  // can also share this cursor prefix without belonging to this chat turn.
  await store.ingest({...message,id:'990',content:'Another question'})
  const cursor = (await store.loadRoom(room)).events.at(-1).seq
  const before = sent.length
  await store.queueUpdate(room,room+'/'+cursor+'/0/0/step/1/0','Looking into it.')
  await store.finishTurn({roomId:room,cursor,text:'Looking into it.'})
  while (await dispatch()) {}
  assert.equal(sent.length-before,2)
  const parent = {channelId:'321',guildId:'123',parentId:null,visibility:'public'}
  const parentRoom = 'discord:321', job = {roomId:parentRoom,jobId:parentRoom+'/1/task/1',objective:'work'}
  await store.ingest({...message,id:'456',route:parent,content:'Track this'})
  const create = () => adapter.createThread(parent,'456','Progress',async()=>{},new AbortController().signal)
  const thread = await create()
  assert.deepEqual(await create(),thread)
  assert.deepEqual(await adapter.createThread(thread,'500','Redesign',async()=>{},new AbortController().signal),thread)
  await assert.rejects(adapter.createThread(thread,'500','Redesign',async()=>{throw Error('disabled')},new AbortController().signal),/disabled/)
  await store.jobState({...job,status:'running'})
  await store.registerJobThread(parentRoom,thread,job.jobId)
  assert.ok(await store.lookupJob(room,job.jobId))
  assert.equal(await store.lookupJob('discord:unrelated',job.jobId),null)
  const count = sent.length
  for (let i=0;i<2;i++) await store.queueJobThreadUpdate(parentRoom,job.jobId,job.jobId+'/step/0/0','Milestone')
  while (await dispatch()) {}
  assert.equal(sent.length,count+1)
  assert.equal(sent.at(-1).content,'Milestone')
  await store.jobState({...job,status:'waiting',waitRound:1,detail:'Need input'})
  await store.jobState({...job,status:'completed',detail:'Done'})
  const results = await pool.query("SELECT room_id, content::jsonb->>'status' AS status FROM clungus_events WHERE kind='job_result' ORDER BY seq")
  assert.deepEqual(results.rows,[{room_id:room,status:'waiting'},{room_id:room,status:'completed'}])
  const emitReceipt = (nonce,id,extra={}) => gateway.actions.MessageCreate.handle({
    id,nonce,channel_id:route.channelId,guild_id:route.guildId,author:bot,type:0,content:'',...extra,
  })
  const flushReceipts = async () => {
    barrier = Promise.withResolvers()
    emitReceipt('0'.repeat(25),'99000')
    await Promise.race([barrier.promise,new Promise((_,reject)=>{
      setTimeout(()=>reject(Error('Gateway receipt queue timed out')),3000).unref()
    })])
  }
  for (const [i,phase] of ['before-fail','after-fail','after-expiry'].entries()) {
    const anchor = String(12000+i), receipt = String(20000+i)
    await store.ingest({...message,id:anchor,content:'Long reply please'})
    const cursor = (await store.loadRoom(room)).events.at(-1).seq
    await store.finishTurn({roomId:room,cursor,replyToId:anchor,text:'x'.repeat(2001)})
    const states = async ()=>(await pool.query(`SELECT state FROM clungus_outbox WHERE room_id=$1
      AND turn_cursor=$2 AND kind='send' ORDER BY id`,[room,cursor])).rows.map(r=>r.state)
    const before = sent.length
    let nonce
    afterSend = async body => {
      nonce = body.nonce
      assert.ok(body.enforce_nonce)
      if (phase==='before-fail') {emitReceipt(nonce,receipt); await flushReceipts()}
      throw Error('HTTP connection lost after POST')
    }
    if (phase==='after-expiry') {
      const leased = await store.claim('send')
      await assert.rejects(adapter.send(leased.route,leased.text,leased.id,leased.replyToId),/delivery .* failed/)
      await pool.query("UPDATE clungus_outbox SET lease_until=now() WHERE id=$1",[leased.id])
      assert.equal(await store.claim('send'),null)
    } else {
      assert.ok(await dispatch())
    }
    afterSend = undefined
    if (phase!=='before-fail') {
      emitReceipt(nonce,receipt,{author:{...bot,id:'98'}})
      emitReceipt(nonce,receipt,{webhook_id:'50'})
      emitReceipt(nonce,receipt,{guild_id:'50'})
      emitReceipt('f'.repeat(25),receipt)
      await flushReceipts()
      assert.deepEqual(await states(),['parked','parked'])
    }
    emitReceipt(nonce,receipt)
    emitReceipt(nonce,receipt) // gateway replay and HTTP race converge on one event
    await flushReceipts()
    assert.deepEqual(await states(),['done','pending'])
    while (await dispatch()) {}
    assert.equal(sent.length,before+2,'first part posted only once')
    assert.deepEqual(await states(),['done','done'])
    const ledger = await pool.query("SELECT metadata->>'replyToId' target,metadata->'gatewayReceipt' observed FROM clungus_events WHERE kind='delivered' AND metadata->>'messageId'=$1",[receipt])
    assert.deepEqual(ledger.rows,[{target:anchor,observed:true}])
  }
  console.log('Discord delivery, duplicate suppression, progress threads, and lost HTTP acknowledgements before failure, after parking and after lease expiry passed.')
} finally {
  Client.prototype.login = login
  await adapter?.close()
  await Promise.all([store.close(),pool.end()])
  await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE')
  await admin.end()
}
