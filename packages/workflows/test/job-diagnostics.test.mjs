import assert from 'node:assert/strict'
import test from 'node:test'
import { assembleRoomPrompt, fitRoomPrompt } from '../../../dist/packages/workflows/src/room-memory.js'
import { emptyObservations, observeWork, isUnchangedJobRead, recordJobDiagnostic } from '../../../dist/packages/workflows/src/job-context.js'

test('the pinned live activity failure survives a 16K repack full of source reads',()=>{
  const notes=[]
  recordJobDiagnostic(notes,363,'shell',{command:'temporal workflow describe --workflow-id incident'},
    JSON.stringify({exitCode:0,output:'Activity function generateHaiku is not registered on this Worker'}))
  const memory={roomId:'job',firstSeq:1,throughSeq:0,state:'',recent:[],summaries:[],evidence:[]}
  const messages=[{role:'user',content:notes.map(n=>n.text).join('\n')}]
  const blocks=Array.from({length:15},()=>[{role:'user',content:'source file line '.repeat(240)}])
  const roomy=assembleRoomPrompt(memory,[],messages,[],[])
  roomy.messages.push(...blocks.flat())
  const packed=fitRoomPrompt(roomy,{contextWindow:16384,maxOutputTokens:4096,memoryLimit:3200})
  assert.ok(packed.messages.length<roomy.messages.length)
  assert.ok(packed.messages.some(m=>m.content?.includes('generateHaiku is not registered')))
})

test('the exact repeated grep with quoted patterns and exit-status echoes is recognized',()=>{
  const state=emptyObservations(), args={
    command:'cd /work && grep -n "export\\|interface\\|type " tools.ts | grep -i haiku; echo "exit:$?"; grep -n DailyHaikuOptions tools.ts; echo "exit2:$?"',
  }
  const receipt=JSON.stringify({status:'completed',exitCode:0,output:'exit:1\nexit2:1'})
  for(const step of [61,62,63]) observeWork(state,step,'shell',args,receipt,true,true)
  assert.match(state.warning,/steps 61 and 62/)
  assert.ok(isUnchangedJobRead(state,{name:'shell',args},true))
})

test('only a fresh completed occurrence can clear a pinned schedule failure',()=>{
  const notes=[], args={scheduleId:'report-daily'}
  const observe=(step,run)=>recordJobDiagnostic(notes,step,'inspect_temporal',args,JSON.stringify({latestOccurrence:run}))
  observe(1,{status:'RUNNING',pending:[{activity:'render',lastFailure:'Not registered'}]})
  observe(2,{status:'RUNNING'})
  assert.equal(notes.length,1)
  observe(3,{status:'COMPLETED'})
  assert.deepEqual(notes,[])
})
