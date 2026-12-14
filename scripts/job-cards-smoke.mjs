// Integration scenario invoked by smoke.mjs in its disposable database and Temporal server.
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { Events, MessageFlags } from 'discord.js'
import { discordJobCards } from '../dist/packages/discord/src/job-cards.js'
import { jobCardsService } from '../dist/packages/runtime/src/job-cards.js'

export async function exerciseJobCards({client,pool,store,parent,thread,until,heard,guidance}) {
  const room='discord:'+parent.channelId, stopId=room+'/1/task/42'
  const steerId='discord:'+thread.channelId+'/1/task/43'
  const inlineId=room+'/1/foreground'
  const start=(jobId,roomId,objective)=>client.workflow.start('JobWorkflow',{
    workflowId:'job:'+jobId,taskQueue:'clungus-jobs',workflowExecutionTimeout:'120 seconds',args:[{jobId,roomId,objective}]})
  const stopper=await start(stopId,room,'stop fixture'), steering=await start(steerId,'discord:'+thread.channelId,'card guidance fixture')
  const selected=[stopId,steerId]
  await until('card jobs running and waiting',async()=>{
    const rows=(await pool.query("select status,detail from clungus_jobs where job_id=any($1)",[selected])).rows
    return rows.some(r=>r.status==='waiting') && rows.some(r=>r.detail.includes('calling grep'))
  })
  const countInlineCards=async()=>(await pool.query('SELECT 1 FROM clungus_job_cards WHERE job_id=$1',[inlineId])).rowCount
  await store.jobState({roomId:room,jobId:inlineId,objective:'Inline only',status:'running',detail:''})
  assert.equal(await countInlineCards(),0)
  // Simulate deployment onto a database with pre-existing jobs and no cards.
  await pool.query('delete from clungus_job_cards')
  await store.init()
  assert.equal(await countInlineCards(),0)
  await pool.query("update clungus_job_cards set settled=true where not (job_id=any($1))",[selected])
  // A pending card inserted before the policy change must not create a thread.
  await pool.query('INSERT INTO clungus_job_cards(room_id,job_id) VALUES($1,$2)',[room,inlineId])
  const service=jobCardsService(pool,store,client,[parent.channelId])
  const bot=new EventEmitter()
  bot.user={id:'4242'}
  const messages=[],edits=[],routes=[]
  let loseAck=true
  bot.rest={
    async post(path,{body}) {
      const sent={...body,id:String(10000+messages.length),path,author:bot.user,timestamp:new Date().toISOString()}
      messages.push(sent)
      if (loseAck) {loseAck=false; throw Error('lost POST response after delivery')}
      return sent
    },
    async get(path) { return messages.filter(m=>m.path===path) },
    async patch(path,{body}) {
      const found=messages.find(m=>path===m.path+'/'+m.id)
      assert.ok(found)
      Object.assign(found,body)
      edits.push(found.id)
      return found
    }
  }
  const adapter=discordJobCards(bot,async r=>assert.ok(r.parentId),service.interact)
  const discord={publishCard:adapter.publish,async createThread(r,anchor,name,check){
    await check()
    assert.equal(r.channelId,parent.channelId)
    assert.ok(anchor && name)
    routes.push(anchor)
    return {...parent,channelId:'card-thread-'+anchor,parentId:parent.channelId,visibility:'public'}
  }}
  async function refresh() {
    await pool.query("update clungus_job_cards set next_check=now() where job_id=any($1) and not settled",[selected])
    while(await service.tick(discord)) {}
    return (await pool.query("select c.id::text,c.job_id,c.message_id,c.settled,coalesce(j.thread_room_id,j.room_id) destination from clungus_job_cards c join clungus_jobs j using(room_id,job_id) where c.job_id=any($1)",[selected])).rows
  }
  let cards=await refresh()
  assert.equal((await pool.query('SELECT settled FROM clungus_job_cards WHERE job_id=$1',[inlineId])).rows[0].settled,true)
  assert.equal((await store.lookupJob(room,inlineId)).threadRoomId,null)
  assert.equal(cards.filter(c=>c.message_id).length,1)
  cards=await refresh()
  assert.equal(messages.length,2)
  assert.equal(cards.filter(c=>c.message_id).length,2)
  assert.equal(routes.length,1)
  const target=cards.find(c=>c.job_id===stopId), blue=cards.find(c=>c.job_id===steerId)
  const live=messages.find(m=>m.id===target.message_id)
  assert.equal(live.flags,MessageFlags.IsComponentsV2)
  assert.match(JSON.stringify(live.components),/Running/)
  assert.ok(live.components[0].components[0].content.includes('grep -n … /dev/null'))
  assert.match(live.components[0].components[0].content,/Updated <t:\d+:R>/)
  assert.ok(!live.components[0].components[0].content.includes('fixture-private-pattern'))
  const controls=live.components[0].components.at(-1).components
  assert.deepEqual(controls.map(b=>b.label),['View steps','Steer','Stop'])

  let sequence=0
  async function press(card,action,options={}) {
    const answer=Promise.withResolvers()
    const i={customId:options.key??'jc:'+action+':'+card.id,id:String(++sequence),channelId:options.channel??card.destination.slice(8),
      guildId:parent.guildId,channel:{isThread:()=>true},isButton:()=>action!=='submit',isModalSubmit:()=>action==='submit',
      inGuild:()=>true,user:{bot:false},memberPermissions:{has:()=>options.writable!==false},
      message:{id:card.message_id,author:bot.user,flags:{has:()=>action==='page'}},
      fields:{getTextInputValue:()=>guidance},async deferReply(){i.deferred=true},async deferUpdate(){i.deferred=true},
      async editReply(r){answer.resolve(r)},async showModal(m){answer.resolve(m.toJSON())},async reply(r){answer.resolve(r)}}
    bot.emit(Events.InteractionCreate,i)
    return answer.promise
  }
  try {
    const log=await press(target,'view')
    assert.match(log.content,/Job steps/)
    assert.match(log.content,/started/)
    assert.match((await press(target,'stop',{channel:thread.channelId})).content,/no longer attached/)
    assert.match((await press(target,'stop',{writable:false})).content,/permission/)
    assert.equal((await stopper.describe()).status.name,'RUNNING')
    assert.equal((await press(blue,'steer')).custom_id,'jc:submit:'+blue.id)
    assert.match((await press(blue,'submit')).content,/Guidance sent/)
    await steering.result()
    assert.match((await press(target,'stop')).content,/Stop requested/)
    await until('stopped confirmation in new progress thread',async()=>{
      return heard({channelId:target.destination.slice(8)},'Stopped the job') && (await stopper.describe()).status.name==='CANCELLED'
    })
    await until('steered job completion',()=>heard(thread,'Card fixture finished violet'))
    cards=await refresh()
    assert.ok(cards.every(c=>c.settled))
    assert.equal(messages.length,2)
    assert.ok(edits.includes(target.message_id) && edits.includes(blue.message_id))
    for(const m of messages) assert.deepEqual(m.components[0].components.at(-1).components.map(b=>b.disabled),[false,true,true])
    const oldCard=messages.find(m=>m.id===target.message_id)
    oldCard.components[0].components.at(-1).components.push({label:'Open studio'})
    await pool.query("UPDATE clungus_job_cards SET rendered_version='studio/old',fingerprint='old',next_check=now() WHERE job_id=$1",[stopId])
    assert.equal(await service.tick(discord),true)
    assert.equal(messages.length,2)
    assert.deepEqual(oldCard.components[0].components.at(-1).components.map(b=>b.label),['View steps','Steer','Stop'])
    assert.match((await press(target,'stop')).content,/already cancelled/)
    const firstPage=await press(blue,'view')
    assert.ok(firstPage.content.includes('read\\_history'))
    const older=firstPage.components[0].toJSON().components[0]
    assert.equal(older.label,'Older steps')
    const oldPage=await press(blue,'page',{key:older.custom_id})
    assert.ok(oldPage.content.includes('read\\_history'))
    assert.ok(oldPage.content.length<firstPage.content.length)
    const latest=oldPage.components[0].toJSON().components.find(b=>b.label==='Latest steps')
    assert.equal((await press(blue,'page',{key:latest.custom_id})).content,firstPage.content)
    console.log('Job cards caught up both existing jobs, recovered a lost Discord ACK, edited in place, routed steps, steering and stop, and retained the final notification.')
  } finally {adapter.close()}
}
