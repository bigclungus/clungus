import assert from 'node:assert/strict'
import test from 'node:test'
import {inventoryRows} from './watch.mjs'
import {winnerProgress} from './watch-votes.mjs'

test('inventory distinguishes an empty bag from old snapshots and ignores invalid counts',()=>{
  assert.equal(inventoryRows({}),undefined)
  assert.equal(inventoryRows({world:{held:'stick'}}),undefined)
  assert.deepEqual(inventoryRows({world:{inventory:{}}}),[])
  assert.deepEqual(inventoryRows({world:{inventory:{dirt:0,stone:-1,torch:0.5,'<tag>':1}}}),[])
})

test('the bag prioritizes the held item and target without losing the full inventory',()=>{
  const inventory={dirt:126,oak_planks:51,stone_pickaxe:1,raw_iron:3,coal:5}
  const state={world:{inventory,held:'stone_pickaxe'},objective:'Find oak logs',target:{item:'raw_iron'}}
  assert.deepEqual(inventoryRows(state),[
    {name:'Stone pickaxe',count:1,held:true},
    {name:'Raw iron',count:3,held:false},
    {name:'Oak planks',count:51,held:false},
    {name:'Coal',count:5,held:false},
    {name:'Dirt',count:126,held:false},
  ])
  delete state.target
  assert.equal(inventoryRows(state)[1].name,'Oak planks')
})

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
  assert.match(sprite('iron_pickaxe'),/^data:image\/svg/)
  assert.equal(sprite('unknown_item'),undefined)
})
