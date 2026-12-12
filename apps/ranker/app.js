const el = id => document.getElementById(id)
let view, busy=false, timer
function node(tag, text, cls) {
  const n=document.createElement(tag)
  n.textContent=text
  if(cls) n.className=cls
  return n
}
function render(data) {
  view=data
  clearTimeout(timer)
  el('count').textContent=data.reviewed+' of '+data.total+' reviewed'
  el('bar').max=data.total || 100
  el('bar').value=data.reviewed
  el('undo').hidden=!data.last
  el('editor').hidden=true
  el('draft').value=''
  const card=data.card
  el('card').hidden=!card
  el('status').textContent=''
  if(!card) {
    if(data.total && data.reviewed===data.total) el('status').textContent='All done. Your ratings are saved.'
    else {
      el('status').textContent=data.retrying?'Trashcan is busy. Retrying Bonsai…':'Bonsai is preparing the next comparison…'
      timer=setTimeout(load,3500)
    }
    return
  }
  const ctx=el('context')
  ctx.replaceChildren(...card.context.map(p=>{
    const row=node('div','','msg')
    row.append(node('b',p.name,p.self?'self':''),node('p',p.text))
    return row
  }))
  ctx.scrollTop=ctx.scrollHeight
  el('date').textContent=new Date(card.context.at(-1).time).toLocaleDateString(undefined,{month:'short',day:'numeric',year:'numeric'})
  el('options').replaceChildren(...card.replies.map((reply,i)=>{
    const key=i===0?'A':'B'
    const button=node('button','','candidate')
    button.append(node('span',key,'tag'),node('span',reply,'body'))
    button.onclick=()=>vote(key.toLowerCase())
    return button
  }))
}
async function load() {
  try {
    const res=await fetch('/api/card')
    if(!res.ok) throw Error('Could not load the review ('+res.status+').')
    render(await res.json())
  } catch(e) {el('status').textContent=e.message;timer=setTimeout(load,5000)}
}
async function write(path,body) {
  if(busy) return
  busy=true
  const controls=[...document.querySelectorAll('button')]
  controls.forEach(b=>b.disabled=true)
  try {
    const res=await fetch(path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})
    const result=await res.json()
    if(!res.ok && res.status!==409) throw Error(result.error || 'Could not save your choice.')
    render(result)
    if(res.status===409) el('status').textContent='This review was already updated. Showing your current comparison.'
    window.scrollTo(0,0)
  } catch(e) {el('status').textContent=e.message}
  finally {busy=false;controls.forEach(b=>b.disabled=false)}
}
function vote(choice) {
  if(!view?.card) return
  return write('/api/vote',{id:view.card.id,choice,...(choice==='rewrite'?{text:el('draft').value,mode:el('mode').value}:{})})
}
el('neither').onclick=()=>vote('neither')
el('skip').onclick=()=>vote('skip')
el('undo').onclick=()=>write('/api/undo',{id:view.last})
el('rewrite').onclick=()=>{el('editor').hidden=false;el('draft').focus()}
el('cancel').onclick=()=>{el('editor').hidden=true}
el('editor').onsubmit=e=>{e.preventDefault();vote('rewrite')}
load()

