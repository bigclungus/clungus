import {mountPublicWatch} from './watch.mjs'
import {mountVotes} from './watch-votes.mjs'

const watch=document.getElementById('watch')
mountPublicWatch(watch,(kind,label)=>{
  document.getElementById('connection').className='connection '+kind
  document.getElementById('connection-label').textContent=label
})
mountVotes(watch)
