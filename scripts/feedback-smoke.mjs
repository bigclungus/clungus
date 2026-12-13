import assert from 'node:assert/strict'
import { ApplicationCommandType, MessageFlags, PermissionFlagsBits } from 'discord.js'
import { feedbackStore } from '../dist/packages/storage/src/feedback.js'
import { feedbackInteractions, feedbackName, registerFeedback } from '../dist/packages/discord/src/feedback.js'

export async function exerciseFeedback(pool,store) {
  const guild='700000000000000001',channelId='700000000000000002',reviewer='700000000000000003'
  const bot={id:'700000000000000004',bot:true}, human={id:'700000000000000005',bot:false}
  const humanId='200000000000000001', botId='200000000000000002', legacyId='200000000000000003'
  const routes=new Map(),commandNames=['Other guild command']
  const client={user:bot,application:{commands:{
    async fetch({guildId}) {assert.equal(guildId,guild);return {some:fn=>commandNames.some(name=>fn({type:ApplicationCommandType.Message,name}))}},
    async create(cmd,id){assert.equal(id,guild);commandNames.push(cmd.name)},
  }}}
  await registerFeedback(client,guild);await registerFeedback(client,guild)
  assert.deepEqual(commandNames,['Other guild command',feedbackName])
  const channel={id:channelId,isThread:()=>false,messages:{fetch:async({message})=>routes.get(message)}}
  const message=(id,author)=>({id,guildId:guild,channelId,author,messageSnapshots:new Map(),system:false})
  routes.set(botId,message(botId,bot));routes.set(humanId,message(humanId,human))
  routes.set(legacyId,message(legacyId,{id:'600000000000000000',bot:true}))
  const room='discord:'+channelId
  await pool.query("INSERT INTO clungus_rooms(room_id,route,last_seq) VALUES($1,$2,1)",[room,{channelId,guildId:guild,parentId:null}])
  await pool.query("INSERT INTO clungus_events(room_id,seq,kind,source_id,author_name,content,metadata,created_at) VALUES($1,1,'inbound',$2,'fixture','fixture','{}',now())",[room,humanId])
  const source={runId:'033061a4-9206-4220-954d-eb78fc0956c0',activityId:'4'}
  await store.finishTurn({roomId:room,cursor:1,text:'fixture',sources:[1],modelSource:source,servedModel:'fixture-v1'})
  await pool.query("UPDATE clungus_outbox SET state='done',receipt=$2 WHERE room_id=$1 AND kind='send'",[room,botId])
  await pool.query("INSERT INTO clungus_legacy_messages(seq,message_id,channel_id,author_name,content,source_ts,created_at,provenance) VALUES(987654,$1,$2,'The Second Clungus','fixture','fixture',now(),'fixture')",[legacyId,channelId])
  const handle=feedbackInteractions(client,guild,new Set([channelId]),feedbackStore(pool))
  let serial=800000000000000000n
  async function invoke(kind,target=botId,action='',opts={}) {
    const id=String(++serial),user=opts.user??reviewer;let res
    const i={id:opts.id??id,user:{id:user,bot:false},channel,guildId:guild,channelId,commandName:feedbackName,commandGuildId:guild,
      targetId:target,targetMessage:routes.get(target),customId:['cf1',action,channelId,target,reviewer].join(':'),
      isButton:()=>kind==='button',isModalSubmit:()=>kind==='modal',isFromMessage:()=>true,
      isMessageContextMenuCommand:()=>kind==='menu',inGuild:()=>true,
      memberPermissions:{has:p=>p.includes(PermissionFlagsBits.ReadMessageHistory)},
      message:{author:bot,flags:{has:f=>f===MessageFlags.Ephemeral}},
      fields:{getTextInputValue:()=>opts.rewrite??'preferred fixture'},
      async deferReply(x){assert.equal(x.flags,MessageFlags.Ephemeral);i.deferred=true},
      async deferUpdate(){i.deferred=true},async editReply(x){assert.ok(i.deferred);res=x},
      async reply(x){assert.equal(x.flags,MessageFlags.Ephemeral);res=x},async showModal(x){res=x.toJSON()},
      ...opts}
    await handle(i);assert.ok(res);return res
  }
  const buttons=r=>r.components.flatMap(b=>b.toJSON().components)
  assert.ok(buttons(await invoke('menu')).some(b=>b.label==='Banger (Use this)'))
  assert.deepEqual(buttons(await invoke('menu',humanId)).map(b=>b.label),['Should’ve replied','Stay quiet'])
  assert.ok(buttons(await invoke('menu',legacyId)).some(b=>b.label==='Rewrite'))
  const state=async(id,author='clungus')=>feedbackStore(pool).review({guild,channel:channelId,message:id,reviewer,author})
  const first=String(++serial);await invoke('button',botId,'favorite',{id:first});await invoke('button',botId,'favorite',{id:first})
  await invoke('button',botId,'quiet')
  assert.deepEqual(await state(botId),{voice:'favorite',participation:'quiet'})
  await invoke('button',botId,'out_of_character')
  await invoke('button',botId,'favorite',{id:first})
  assert.equal((await state(botId)).voice,'out_of_character')
  assert.equal((await invoke('button',botId,'rewrite')).custom_id,'cf1:submit:'+channelId+':'+botId+':'+reviewer)
  await invoke('modal',botId,'submit');await invoke('modal',botId,'submit',{rewrite:'changed fixture'})
  assert.equal((await state(botId)).rewrite,'changed fixture')
  await invoke('button',botId,'undo_rewrite');await invoke('button',botId,'undo_voice');await invoke('button',botId,'favorite',{id:first})
  assert.deepEqual(await state(botId),{participation:'quiet'})
  await invoke('button',humanId,'reply');await invoke('button',humanId,'quiet')
  assert.deepEqual(await state(humanId,'human'),{participation:'quiet'})
  for(const options of [{user:human.id},{guildId:'wrong'},{channelId:'wrong'},{memberPermissions:{has:()=>false}}])
    assert.match((await invoke('button',botId,'bad',options)).content,/unavailable/)
  await invoke('modal',humanId,'submit');assert.ok(!(await state(humanId,'human')).rewrite)
  routes.get(botId).messageSnapshots.set('forward',{});assert.match((await invoke('button',botId,'bad')).content,/unavailable/)
  await invoke('button',legacyId,'good')
  const refs=(await pool.query('SELECT message_id,field,turn_cursor,served_model FROM clungus_feedback WHERE guild_id=$1',[guild])).rows
  assert.ok(refs.filter(r=>r.message_id===botId).every(r=>r.turn_cursor===1 && r.served_model==='fixture-v1'))
  assert.equal(refs.find(r=>r.message_id===humanId).turn_cursor,1)
  assert.equal(refs.find(r=>r.message_id===legacyId).served_model,null)
  assert.equal(refs.length,5)
  assert.deepEqual((await pool.query('select model_source from clungus_outbox where receipt=$1',[botId])).rows[0].model_source,source)
  assert.equal((await pool.query("SELECT count(*)::int n FROM clungus_outbox WHERE room_id=$1",[room])).rows[0].n,1)
  console.log('Private feedback passed registration, historical targets, access checks, provenance, independent ratings, rewrites, undo and delayed duplicates.')
}
