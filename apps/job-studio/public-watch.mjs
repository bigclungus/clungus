import './watch-theme.mjs'
import {mountPublicWatch} from './watch.mjs'
import {mountVotes} from './watch-votes.mjs'

const watch=document.getElementById('watch')
let updateWinner
mountPublicWatch(watch,(kind,label)=>{
  document.getElementById('connection').className='connection '+kind
  document.getElementById('connection-label').textContent=label
},state=>updateWinner?.(state))
updateWinner=mountVotes(watch)
