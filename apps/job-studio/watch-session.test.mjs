import test from 'node:test'
import assert from 'node:assert/strict'
import {setImmediate} from 'node:timers/promises'
import {watchSession} from './watch-session.mjs'

function fixture(t,...outcomes) {
  t.mock.timers.enable({apis:['setTimeout','Date']})
  const host=new EventTarget()
  const log=[]
  const players=[]
  const close=watchSession({
    host,
    authorize(signal) {
      log.push('authorize')
      const result=outcomes.shift()
      if (result instanceof Error) throw result
      return typeof result==='function' ? result(signal) : result
    },
    open(session,expired) {
      log.push('open '+session)
      players.push(expired)
      return ()=>log.push('stop '+session)
    },
    waiting(){log.push('waiting')},
    denied(){log.push('denied')},
  })
  t.after(close)
  return {
    log,players,
    send:type=>host.dispatchEvent(new Event(type)),
    async tick(ms=0){t.mock.timers.tick(ms);await setImmediate()},
  }
}

test('network recovery renews the session and a second expiry backs off before retrying',async t=>{
  const {log,players,send,tick}=fixture(t,'a',new Error('offline'),'b',new Error('503'),'c')
  await tick()
  players[0](401)
  players[0](401)
  await tick()
  assert.deepEqual(log,['authorize','open a','stop a','waiting','authorize','waiting'])
  send('online')
  send('online')
  await tick()
  assert.equal(log.at(-1),'open b')
  players[0](403)
  players[1](401)
  await tick(1999)
  assert.equal(log.at(-1),'waiting')
  await tick(1)
  assert.equal(log.at(-2),'authorize')
  await tick(4000)
  assert.equal(log.at(-1),'open c')
  assert.equal(players.length,3)
  assert.equal(log.includes('denied'),false)
})

for (const initial of ['a',undefined]) {
  test((initial?'HTTP 403':'Rejected sign-in')+' stops retries across browser lifecycle events',async t=>{
    const {log,players,tick,send}=fixture(t,initial)
    await tick()
    if (initial) players[0](403)
    assert.equal(log.at(-1),'denied')
    send('online')
    send('pageshow')
    await tick(60000)
    assert.equal(log.filter(item=>item==='authorize').length,1)
  })
}

test('timed-out and suspended SDK calls cannot mount a late player after a successful retry',async t=>{
  const stale=Promise.withResolvers(), hidden=Promise.withResolvers()
  const signals=[]
  const {log,players,send,tick}=fixture(t,...[stale,hidden].map(call=>signal=>{
    signals.push(signal)
    return call.promise
  }),'fresh')
  await tick(20000)
  assert.ok(signals[0].aborted)
  await tick(1000)
  send('pagehide')
  assert.ok(signals[1].aborted)
  send('online')
  await tick(60000)
  assert.equal(players.length,0)
  send('pageshow')
  await tick()
  stale.resolve('stale')
  hidden.resolve('hidden')
  await tick()
  assert.equal(players.length,1)
  assert.equal(log.at(-1),'open fresh')
})

test('a prolonged outage retries up to a 30 second interval and resumes automatically',async t=>{
  const {log,tick}=fixture(t,...Array(7).fill(new Error('503')),'fresh')
  for(const delay of [1000,2000,4000,8000,16000,30000,30000]){
    await tick(delay-1)
    assert.equal(log.at(-1),'waiting')
    await tick(1)
  }
  assert.equal(log.at(-1),'open fresh')
})
