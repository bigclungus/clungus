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
