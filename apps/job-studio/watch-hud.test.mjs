import assert from 'node:assert/strict'
import test from 'node:test'
import {winnerProgress} from './watch-votes.mjs'

test('winning ideas are queued until a matching planner acknowledgment arrives',()=>{
  const winner={endedAt:100,text:'Mine iron'}
  const queued={status:'queued',label:'Winner queued',focus:''}
  for (const viewer of [undefined,{endedAt:99,status:'active'},{endedAt:101,status:'complete'},{endedAt:100,status:'other'}]) {
    assert.deepEqual(winnerProgress(winner,{viewer,objective:'Find food'}),queued)
  }
  assert.deepEqual(winnerProgress(winner),queued)
  for (const [status,label] of Object.entries({
    planning:'Planning',active:'In progress',retrying:'Replanning',complete:'Plan finished',expired:'Expired',
  })) {
    const state={viewer:{endedAt:100,status},objective:'Find a cave'}
    assert.deepEqual(winnerProgress(winner,state),{status,label,focus:status==='active'?'Now · Find a cave':''})
    assert.equal(winnerProgress(winner,{...state,objective:'Mine iron'}).focus,'')
  }
})

import {playerSlots} from './watch-loadout.mjs'
import {sprite} from './watch-items.mjs'

test('HUD slot positions include worn equipment, offhand and a selected empty hand',()=>{
  const items=playerSlots({selected:2,slots:[
    {slot:5,name:'iron_helmet',count:1},{slot:45,name:'shield',count:1},
    {slot:9,name:'oak_log',count:64},{slot:36,name:'oak_log',count:5},
    {slot:37,name:'iron_pickaxe',count:1,durability:19,max:250},
  ]})
  assert.equal(items[5].title,'Head · iron helmet')
  assert.equal(items[45].title,'Offhand · shield')
  assert.equal(items[36].title,'Hotbar 1 · oak log × 5')
  assert.equal(items[9].item.count,64)
  assert.equal(items[37].title,'Hotbar 2 · iron pickaxe · 19/250')
  assert.deepEqual(items[38],{active:true,title:'Hotbar 3 · empty',item:undefined})
  assert.equal(items.filter(i=>i.active).length,1)
  for(const id of ['iron_pickaxe','iron_helmet','crafting_table','oak_log','coal','raw_iron','cobbled_deepslate']) {
    assert.match(sprite(id),/^data:image\/png;base64,iVBOR/)
  }
  assert.notEqual(sprite('oak_log'),sprite('oak_planks'))
  assert.match(sprite('helmet'),/^data:image\/svg/)
  assert.equal(sprite('unknown_item'),undefined)
})

import {sinceLastDeath} from './watch-deaths.mjs'

test('death timer uses elapsed wall time and resets on a new death',()=>{
  const at=1797449934000
  assert.equal(sinceLastDeath(undefined,at),'')
  assert.equal(sinceLastDeath(at,at-500),'0s since last death')
  assert.equal(sinceLastDeath(at,at+61000),'1m 1s since last death')
  assert.equal(sinceLastDeath(at,at+3600000),'1h 0m 0s since last death')
  assert.equal(sinceLastDeath(at,at+90061000),'1d 1h 1m 1s since last death')
  assert.equal(sinceLastDeath(at+90060000,at+90061000),'1s since last death')
})

import {formatSplit} from './watch-speedrun.mjs'
test('speedrun split times support long runs and a zero-duration first observation',()=>{
  assert.equal(formatSplit(1000,1000),'00:00:00')
  assert.equal(formatSplit(1000,3_702_000),'01:01:41')
  assert.equal(formatSplit(1000,90_062_000),'25:01:01')
  assert.equal(formatSplit(1000,0),'00:00:00')
})
