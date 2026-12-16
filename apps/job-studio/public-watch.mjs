import './watch-theme.mjs'
import {sinceLastDeath} from './watch-deaths.mjs'
import {mountPublicWatch} from './watch.mjs'
import {mountVotes} from './watch-votes.mjs'

const watch=document.getElementById('watch')
let updateWinner
mountPublicWatch(watch,(kind,label)=>{
  document.getElementById('connection').className='connection '+kind
  document.getElementById('connection-label').textContent=label
},state=>updateWinner?.(state))
updateWinner=mountVotes(watch)

const log=document.createElement('details')
log.className='agenda death-log'
log.open=true
log.innerHTML='<summary><strong>Death log<small role="timer"></small></strong> <span></span></summary><p role="status">Checking history…</p><ol></ol>'
watch.querySelector('.history').before(log)
const count=log.querySelector('span'), status=log.querySelector('p'), list=log.querySelector('ol')
const format=new Intl.DateTimeFormat(undefined,{dateStyle:'medium',timeStyle:'short'})
const timer=log.querySelector('[role="timer"]')
let previous,lastDeath,loading=false
function tick() {
  if (!document.hidden) timer.textContent=sinceLastDeath(lastDeath)
}
async function refreshDeaths() {
  if (document.hidden || loading) return
  loading=true
  try {
    const response=await fetch(new URL('api/watch/deaths',document.baseURI),{
      credentials:'omit',cache:'no-store',redirect:'error',signal:AbortSignal.timeout(6000)})
    if (!response.ok) throw Error()
    const data=await response.json()
    const {total,entries}=data
    lastDeath=entries[0]?.at
    tick()
    status.textContent=!total?'No deaths recorded.':total>entries.length?'Latest '+entries.length+' deaths':''
    const key=JSON.stringify(data)
    if (previous===key) return
    count.textContent=String(total)
    list.replaceChildren(...entries.map(({at,cause,turn})=>{
      const row=document.createElement('li'), title=document.createElement('span')
      const time=document.createElement('time'), detail=document.createElement('small')
      title.textContent=cause==='unknown'?'Unknown cause':cause[0].toUpperCase()+cause.slice(1)
      time.dateTime=new Date(at).toISOString()
      time.title=new Date(at).toLocaleString()
      time.textContent=format.format(at)
      detail.textContent='Turn '+turn
      row.append(title,detail,time)
      return row
    }))
    previous=key
  } catch {status.textContent='History unavailable. Retrying…'}
  finally {loading=false}
}
document.addEventListener('visibilitychange',refreshDeaths)
log.addEventListener('toggle',refreshDeaths)
setInterval(tick,1000)
setInterval(refreshDeaths,15000)
refreshDeaths()
