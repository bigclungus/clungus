// Pixel Perfection Legacy by XSSheep and Nova Wostra. See the public
// viewer README for attribution, licensing and regeneration instructions.
import icons from './watch-icons.json' with {type:'json'}

// Original fallback marks for items absent from the texture pack. Only known shapes and palette colors become
// SVG. Keep the precise registry name available on every occupied slot.
const colors={
  wooden:'#bb8344',stone:'#999b9b',iron:'#e6eaef',golden:'#ffce39',gold:'#ffce39',
  diamond:'#49e9de',leather:'#b1693c',netherite:'#776478',chainmail:'#adb0af',copper:'#ed9562',
  acacia:'#c76632',birch:'#ead596',oak:'#c2965b',spruce:'#966337',jungle:'#c98860',
  dark:'#704726',mangrove:'#9b4235',cherry:'#f9b8bc',pale:'#ded9c4',bamboo:'#c5bd4d',
  crimson:'#993d69',warped:'#248b83',dirt:'#a4714d',sand:'#eeda9e',gravel:'#a99e99',
  cobblestone:'#979796',deepslate:'#565863',cobbled:'#62616b',tuff:'#767d70',
  granite:'#b98073',andesite:'#979890',diorite:'#dbdbd6',obsidian:'#412f5a',
  redstone:'#fb3038',emerald:'#31e071',lapis:'#4061e4',coal:'#454346',flint:'#565765',
}
const shapes={
  helmet:'M3 3h10v2h1v8h-3V9H5v4H2V5h1z',
  chestplate:'M2 2h3v2h6V2h3v1h1v5h-3v6H4V8H1V3h1z',
  leggings:'M3 2h10v12h-4V7H7v7H3z',
  boots:'M3 5h4v8H1v-3h2zm6 0h4v5h2v3H9z',
  shield:'M2 3l6-2 6 2v7l-6 5-6-5z',
  pickaxe:'M3 3h2V2h5v1h2v2h2v2h1v5h-1v2h-1V9h-2V7H9V5H7V4H3z',
  axe:'M6 2h4v1h2v2h2v4h-3V8H9V6H4V4h2z',
  shovel:'M9 3l5-2 1 1-2 5-3 1-2-2z',
  hoe:'M5 2h6v2h2v2h-3V5H8V4H5z',
  sword:'M5 9l8-8h2v3L7 11z',
  ingot:'M1 9l5-5h7l2 3-5 5H2z',
  gem:'M2 6l3-4h6l3 4v4l-5 4H6l-4-4z',
  food:'M2 7l3-3h3l2-2h3l2 3v4l-3 3H8l-2 2H3l-2-3z',
  apple:'M2 6l3-2 3 1 3-1 3 2v5l-3 4-3-1-3 1-3-4z',
  steak:'M2 9l6-6h5l2 3v4l-5 3H4z',
  seed:'M2 4h3v3H2zm6-2h4v3H8zm2 7h4v3h-4zm-6 1h3v4H4z',
}
const cache=new Map()
function shade(color,n) {
  return '#'+color.slice(1).match(/../g).map(v=>Math.min(255,Math.max(0,parseInt(v,16)+n)).toString(16).padStart(2,'0')).join('')
}
function draw(id) {
  const [base]=id.split('_'), kind=id.split('_').at(-1)
  const material=colors[base] || colors[kind]
  let svg=''
  const path=(d,c,edge='none')=>{svg+='<path d="'+d+'" fill="'+c+'" stroke="'+edge+'"/>'}
  const box=(x,y,w,h,c)=>path('M'+x+' '+y+'h'+w+'v'+h+'h-'+w+'z',c)
  const shape=(type,c)=>path(shapes[type],c,'#241d22')
  const stick=()=>{path('M1 13 11 3l2 2L3 15H1z','#583519');path('M2 13 11 4l1 1-9 9z','#cb9354')}
  if (id==='stick') stick()
  else if (['pickaxe','axe','hoe','shovel','sword'].includes(kind)) {
    stick()
    shape(kind,material||'#dddde0')
    if (kind==='sword') path('M2 7h2l5 5v2H7L2 9z','#a48458','#251c16')
    else box(kind==='shovel'?11:8,3,2,1,'#fff9')
  } else if (['helmet','chestplate','leggings','boots','shield'].includes(kind)) {
    shape(kind,material||'#b39a75')
    if (kind==='shield') path('M4 4l4-1v9l-4-3z','#785233')
    else box(4,kind==='boots'?6:5,2,3,'#fff7')
  } else if (kind==='ingot') {
    shape('ingot',material||'#babbbd')
    path('M3 9l4-4h5L8 9z','#fff9')
  } else if (/^(raw_|coal$|charcoal|diamond$|emerald$|lapis_|flint$|redstone$|quartz$)/.test(id)) {
    const c=id.startsWith('raw_') ? ({iron:'#d5a07b',copper:'#ef8850',gold:'#f5c443'}[kind]||'#aaaabb') : material||'#cbc6be'
    shape('gem',c)
    path('M3 6l3-3h4L7 6z','#fffa')
    path('M4 10h6l3-4v4l-5 4z','#0005')
  } else if (kind==='apple') {
    shape('apple',base==='golden'?colors.gold:'#ec3944')
    path('M7 5V1h2v2l4-2v2l-4 2z','#6dab34')
    box(4,6,2,3,'#fff9')
  } else if (kind==='torch') {
    box(7,5,3,10,'#795132');box(7,5,1,9,'#d2a16a');box(6,2,5,5,'#ff8822');box(7,1,3,4,'#fff279')
  } else if (kind==='seeds' || kind==='sapling' || kind==='wheat') shape('seed',kind==='wheat'?'#eed063':'#8bc74e')
  else if (/beef|chicken|porkchop|mutton|cod$|salmon|rabbit$|flesh|leather$/.test(id)) {
    shape('steak',base==='cooked'||id==='leather'?'#b7643a':'#ed8080')
    path('M3 9h3l3-3h4v1h-3l-3 3H3z','#ffd2a7')
  } else if (/bread|potato|carrot|melon|berries/.test(id)) {
    shape('food',kind==='carrot'?'#f18e21':kind==='berries'?'#c62b47':'#df9a43')
    path('M4 6h2l2 3H6zm4-2h2l2 3h-2z','#ffdd89')
  } else if (material || /table|furnace|chest|grass|leaves|snow|clay|glass|wool|bedrock|moss/.test(id)) {
    const log=kind==='log'||kind==='wood'
    const table=id==='crafting_table'
    const c=log?(base==='birch'?'#d8d4c0':'#795536'):table||kind==='chest'?'#b97d42':/leaves|grass|moss/.test(id)?'#639a42':material||'#979694'
    const top=log?'#e5b671':table?'#ce8d51':shade(c,39)
    path('M1 4 8 1l7 3v8l-7 3-7-3z',c,'#211c1b')
    path('M8 7l7-3v8l-7 3z',shade(c,-40))
    path('M1 4l7-3 7 3-7 3z',top)
    if (log) {
      path('M4 4l4-2 4 2-4 2z','#aa7041')
      box(7,4,2,1,top)
      for(const x of [2,5,9,13])box(x,6,1,6,'#31201270')
    } else if (table || kind==='planks' || kind==='chest') {
      path('M1 7l7 3 7-3v1l-7 3-7-3zM1 10l7 3 7-3v1l-7 3-7-3z','#4b2d1b')
      if(table) {
        path('M3 3l7 3m-4-4 7 3M3 5l7-3M6 6l7-3M3 6v7M7 7v7M13 6v7','none','#522a18')
        box(4,8,2,3,'#c1c1bc')
      } else if(kind==='chest')box(4,8,2,3,'#eee5c4')
    } else if(kind==='furnace') {
      box(2,7,5,2,'#303030');box(3,10,4,2,'#242424')
    } else {
      for(let i=0;i<14;i++)box(2+(i*7)%12,6+(i*5)%6,1+i%2,1,i%3?'#0003':'#fff4')
      if(kind==='ore')for(const x of [3,5,10,12])box(x,7+x%4,2,2,material||'#ddd')
    }
  } else return
  return 'data:image/svg+xml,'+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" shape-rendering="crispEdges">'+svg+'</svg>')
}
export function sprite(id) {
  if (!cache.has(id)) cache.set(id,Object.hasOwn(icons,id)?'data:image/png;base64,'+icons[id]:draw(id))
  return cache.get(id)
}
