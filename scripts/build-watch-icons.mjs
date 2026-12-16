// Optional offline regeneration. Run from the repo root with Node 22,
// ImageMagick 7 and the extracted pack and registry described in the README.
import {readFileSync,readdirSync,writeFileSync} from 'node:fs'
import {execFileSync} from 'node:child_process'
import {crc32,deflateSync} from 'node:zlib'
const [, ,cwd,registry]=process.argv
const items=JSON.parse(readFileSync(registry))
const files=new Set(['item','block','gui/sprites/container/slot'].flatMap(dir=>
  readdirSync(cwd+'/'+dir).filter(x=>x.endsWith('.png')).map(x=>dir+'/'+x.slice(0,-4))))
const icons={}
const sources=new Set()
for(const name of [...items,'helmet','chestplate','leggings','boots']) {
  const id=name.replace(/^waxed_/,'').replace(/_wood$/,'_log').replace(/_hyphae$/,'_stem')
  const item=['item/'+id,'gui/sprites/container/slot/'+id].find(f=>files.has(f))
  const base='block/'+id
  const side=[base+'_side',base].find(f=>files.has(f))
  if(!item && !side) continue
  const faces=item?[item]:[side,...['_front','_top'].map(s=>files.has(base+s)?base+s:side)]
  icons[name]=faces
  for(const face of faces) sources.add(face)
}
// Decode local PNGs, taking the first frame of animated textures.
const pixels=new Map()
const names=[...sources].sort()
for(let i=0;i<names.length;i+=64) {
  const group=names.slice(i,i+64)
  const raw=execFileSync('magick',[...group.map(n=>n+'.png'),'-crop','16x16+0+0','+repage',
    '-background','none','-gravity','northwest','-extent','16x16','-depth','8','rgba:-'],{cwd})
  if(raw.length!==group.length*1024) throw Error('Unexpected texture size')
  group.forEach((n,k)=>pixels.set(n,raw.subarray(k*1024,k*1024+1024)))
}
function cube([side,front,top]) {
  const image=Buffer.alloc(32*32*4)
  for(let y=0;y<32;y++) for(let x=0;x<32;x++) {
    const dx=x+0.5-16,dy=y+0.5
    const v=dy-16+Math.abs(dx)/2
    const u=v<0?dy+dx/2:dx<0?dx+16:dx
    const t=v<0?dy-dx/2:v
    if(u<0 || u>=16 || t<0 || t>=16) continue
    const face=v<0?top:dx<0?front:side
    const offset=4*(Math.floor(u)+16*Math.floor(t))
    for(let c=0;c<4;c++) image[(y*32+x)*4+c]=Math.round(face[offset+c]*(c===3||v<0?1:dx<0?.88:.67))
  }
  return image
}
// Encode the small RGBA icons individually so both viewer hosts can use
// the same URLs without extra requests, canvas access or inline styles.
function chunk(type,bytes) {
  const data=Buffer.concat([Buffer.from(type),bytes])
  const out=Buffer.alloc(data.length+8)
  out.writeUInt32BE(bytes.length)
  data.copy(out,4)
  out.writeUInt32BE(crc32(data),data.length+4)
  return out
}
function png(data) {
  const size=data.length===1024?16:32
  const rows=Buffer.alloc((size*4+1)*size)
  for(let y=0;y<size;y++) data.copy(rows,1+y*(size*4+1),y*size*4,(y+1)*size*4)
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),
    chunk('IHDR',Buffer.from([0,0,0,size,0,0,0,size,8,6,0,0,0])),
    chunk('IDAT',deflateSync(rows,{level:9})),chunk('IEND',Buffer.alloc(0))]).toString('base64')
}
const out={}
for(const [id,faces] of Object.entries(icons)) {
  const [base,...rest]=faces.map(f=>pixels.get(f))
  if(!base.some((v,i)=>i%4===3 && v)) continue
  const flat=!rest.length || base.filter((v,i)=>i%4===3 && !v).length>48
  out[id]=png(flat?base:cube([base,...rest]))
}
writeFileSync('apps/job-studio/watch-icons.json',JSON.stringify(out,null,1)+'\n')
console.log(Object.keys(out).length+' icons')
