import {Common,DiscordSDK,Events} from '@discord/embedded-app-sdk'
import {mountWatch} from './watch.mjs'

const watch=document.getElementById('watch')
const applicationId=document.body.dataset.applicationId
let sdk,closePlayer,presentation,lastRenewal=0

// One subscription per Activity, including across OAuth session renewals.
// Some Discord clients only report the iframe resize. Never wait for an
// optional host command before starting playback.
function observePresentation() {
  const view=new EventTarget()
  const refresh=()=>view.dispatchEvent(new Event('change'))
  const subscribe=(event,handler)=>void sdk.subscribe(event,handler).catch(()=>{})
  subscribe(Events.ACTIVITY_LAYOUT_MODE_UPDATE,({layout_mode})=>{
    view.pip=layout_mode===Common.LayoutModeTypeObject.PIP
    refresh()
  })
  subscribe(Events.ORIENTATION_UPDATE,refresh)
  subscribe(Events.THERMAL_STATE_UPDATE,({thermal_state})=>{
    view.hot=thermal_state>=Common.ThermalStateTypeObject.SERIOUS
  })
  void sdk.commands.setConfig({use_interactive_pip:true}).catch(()=>{})
  return view
}

function status(kind,label) {
  document.getElementById('connection').className='connection '+kind
  document.getElementById('connection-label').textContent=label
}

function message(text) {
  const p=document.createElement('p')
  p.textContent=text
  watch.replaceChildren(p)
}

async function authorize() {
  const {code}=await sdk.commands.authorize({
    client_id:applicationId,response_type:'code',state:crypto.randomUUID(),prompt:'none',scope:['identify'],
  })
  const response=await fetch(new URL('api/watch/session',document.baseURI),{
    method:'POST',headers:{'content-type':'application/json'},redirect:'error',cache:'no-store',
    body:JSON.stringify({code,channelId:sdk.channelId,guildId:sdk.guildId}),
    signal:AbortSignal.timeout(20000),
  })
  if (!response.ok) throw new Error()
  const {accessToken,session}=await response.json()
  await sdk.commands.authenticate({access_token:accessToken})
  presentation??=observePresentation()
  closePlayer=mountWatch(watch,{token:session,status,denied,presentation})
}

async function denied(code) {
  if (!closePlayer) return
  closePlayer()
  closePlayer=undefined
  // Renew a short-lived gateway session without persisting either credential.
  if (code===401 && Date.now()-lastRenewal>30000) {
    lastRenewal=Date.now()
    status('offline','Reconnecting')
    message('Reconnecting to Discord…')
    try {await authorize();return} catch {}
  }
  disconnected()
}

function disconnected() {
  status('offline','Disconnected')
  message('Open this Activity from an allowed Discord channel to watch Clungcraft.')
}

async function start() {
  if (location.origin!=='https://'+applicationId+'.discordsays.com' || window.parent===window) return disconnected()
  sdk=new DiscordSDK(applicationId,{disableConsoleLogOverride:true})
  await sdk.ready()
  await authorize()
}
void start().catch(disconnected)
