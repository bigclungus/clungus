import {mountPublicWatch} from './watch.mjs'

mountPublicWatch(document.getElementById('watch'),(kind,label)=>{
  document.getElementById('connection').className='connection '+kind
  document.getElementById('connection-label').textContent=label
})
