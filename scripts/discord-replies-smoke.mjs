// Run against a disposable database. Discord login and HTTP delivery are intercepted.
import assert from 'node:assert/strict'
import { Client, MessagePayload } from 'discord.js'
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
let adapter
const login = Client.prototype.login
try {
  await admin.query('CREATE SCHEMA ' + schema)
  await store.init()
  await initControl(pool)
  Client.prototype.login = async function () {
    this.channels.fetch = async id => {
      assert.equal(id, route.channelId)
      return {
        ...route, client:this, isThread:()=>true, isSendable:()=>true, messages:{resolveId:id=>id},
        async send(options) {
          sent.push(MessagePayload.create(this, options).resolveBody().body)
          return {id:String(700 + sent.length)}
        },
      }
    }
  }
  adapter = await startDiscord({token:'fixture',channelIds:[route.parentId],onMessage:async()=>{}})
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
  console.log('Progress, deduplication, room scoping, reply payload and multipart delivery passed.')
} finally {
  Client.prototype.login = login
  await adapter?.close()
  await Promise.all([store.close(),pool.end()])
  await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE')
  await admin.end()
}
