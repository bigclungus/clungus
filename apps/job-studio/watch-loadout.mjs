import {sprite} from './watch-items.mjs'

const gear=['helmet','chestplate','leggings','boots','shield']
const range=(start,n)=>Array.from({length:n},(_,i)=>i+start)
const quick=range(36,9), pack=range(9,27), equip=[5,6,7,8,45]
const slots=ids=>ids.map(i=>'<span class="cell" data-slot="'+i+'"></span>').join('')
export const loadoutMarkup=`
  <div class="game-hud" hidden aria-label="Player inventory" role="group">
    <div class="pocket">
      <div class="equipment">${slots(equip)}<div class="craft-grid" hidden>${slots([1,2,3,4,0])}</div></div>
      <div class="pack">${slots(pack)}</div>
      <div class="quick">${slots(quick)}</div>
    </div>
    <div class="belt">
      <div class="meters"><div class="hearts"></div><div class="hunger"></div></div>
      <div class="xp"><progress max="1" aria-label="Experience"></progress><b></b></div>
      <div class="quick">${slots(quick)}</div>
    </div>
    <output class="slot-tip" hidden></output>
  </div>`

const names=['Crafting result','Crafting 1','Crafting 2','Crafting 3','Crafting 4','Head','Chest','Legs','Feet']
function label(slot) {
  if (slot===45) return 'Offhand'
  return names[slot] || (slot>=36?'Hotbar '+(slot-35):'Bag '+(slot-8))
}

export function playerSlots({slots,selected}) {
  const items=new Map(slots.map(s=>[s.slot,s]))
  return range(0,46).map(slot=>{
    const item=items.get(slot)
    const name=item?.name.replaceAll('_',' ')
    const title=label(slot)+' · '+(name?name+(item.count>1?' × '+item.count:''):'empty')+
      (item?.max?' · '+item.durability+'/'+item.max:'')
    return {item,title,active:slot===36+selected}
  })
}

function paint(cell,slot,{item,title,active}) {
  cell.classList.toggle('selected',active)
  if (cell.dataset.title===title) return
  cell.dataset.title=title
  cell.setAttribute('role','img')
  cell.setAttribute('aria-label',title)
  const empty=slot===45?gear[4]:gear[slot-5]
  const id=item?.name || empty
  cell.classList.toggle('placeholder',!item)
  cell.replaceChildren()
  if (!id) return
  const src=sprite(id)
  if (src) {
    const image=new Image()
    image.src=src
    image.alt=''
    image.draggable=false
    cell.append(image)
  } else {
    const text=document.createElement('span')
    const parts=id.split('_')
    text.textContent=(parts.length===1?id.slice(0,2):parts.map(s=>s[0]).join('').slice(0,3)).toUpperCase()
    cell.append(text)
  }
  if (item?.count>1) {
    const count=document.createElement('b')
    count.textContent=item.count
    cell.append(count)
  }
  if (item?.max && item.durability<item.max) {
    const bar=document.createElement('progress')
    bar.max=item.max
    bar.value=item.durability
    bar.className=bar.position<0.25?'worn':bar.position<0.55?'used':''
    cell.append(bar)
  }
}

function meter(node,value,type) {
  const full=Math.max(0,Math.min(20,Math.ceil(value)))
  node.setAttribute('aria-label',type+' '+value)
  const shape=type==='Health'?'M1 2h3v1h2V2h3v1h1v3L5 10 0 6V3h1z':'M4 1h4v1h1v1h1v3H9v1H6L4 9H3v1H1V9H0V7h1V6h2l1-1z'
  node.innerHTML=range(0,10).map(i=>`<svg viewBox="-1 0 12 11" aria-hidden="true" shape-rendering="crispEdges">
    <path d="${shape}" fill="#342a29" stroke="#191615"/>
    <svg width="${Math.min(2,Math.max(0,full-2*i))*5}" height="11" overflow="hidden">
      <path d="${shape}" fill="currentColor"/><path d="${type==='Health'?'M1 3h2v1H1z':'M5 2h2v1H5z'}" fill="#ffdcc4"/>
    </svg></svg>`).join('')
}
const rendered=new WeakMap()
export function renderLoadout(root,world) {
  const data=world?.loadout
  root.hidden=!data
  if (!data) return
  const key=JSON.stringify([data,world.hp,world.food])
  if (rendered.get(root)===key) return
  if (!rendered.has(root)) {
    const tip=root.querySelector('output')
    let timer
    const inspect=event=>{
      const cell=event.target.closest('.cell')
      if (!cell) return
      clearTimeout(timer)
      tip.textContent=cell.dataset.title
      tip.hidden=false
      if (event.type==='click') timer=setTimeout(()=>tip.hidden=true,2400)
    }
    root.addEventListener('pointerover',inspect)
    root.addEventListener('click',inspect)
    root.addEventListener('pointerout',event=>{if(event.pointerType==='mouse') tip.hidden=true})
  }
  rendered.set(root,key)
  root.querySelector('output').hidden=true
  const items=playerSlots(data)
  root.querySelector('.craft-grid').hidden=!data.slots.some(s=>s.slot<5)
  for (const cell of root.querySelectorAll('.cell')) {
    const i=Number(cell.dataset.slot)
    paint(cell,i,items[i])
  }
  meter(root.querySelector('.hearts'),world.hp,'Health')
  meter(root.querySelector('.hunger'),world.food,'Food')
  const xp=root.querySelector('.xp')
  xp.hidden=data.progress===undefined
  xp.querySelector('progress').value=data.progress??0
  xp.querySelector('b').textContent=data.level||''
}
