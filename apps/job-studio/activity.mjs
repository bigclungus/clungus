import './watch-theme.mjs'
import {Common,DiscordSDK,Events,RPCErrorCodes} from '@discord/embedded-app-sdk'
import {watchSession} from './watch-session.mjs'
import {mountWatch} from './watch.mjs'

const watch=document.getElementById('watch')
const applicationId=document.body.dataset.applicationId
let sdk,presentation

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

async function exchange(signal) {
  const {code}=await sdk.commands.authorize({
    client_id:applicationId,response_type:'code',state:crypto.randomUUID(),prompt:'none',scope:['identify'],
  })
  signal.throwIfAborted()
  const response=await fetch(new URL('api/watch/session',document.baseURI),{
    method:'POST',headers:{'content-type':'application/json'},redirect:'error',cache:'no-store',
    body:JSON.stringify({code,channelId:sdk.channelId,guildId:sdk.guildId}),
    signal,
  })
  // A missing permission or malformed request is final. Network failures,
  // transient credentials, throttling and a restarting gateway are retryable.
  if (response.status>=400 && response.status<500 && ![401,408,429].includes(response.status)) return
  if (!response.ok) throw new Error()
  const {accessToken,session}=await response.json()
  signal.throwIfAborted()
  if (!accessToken || !session) return
  await sdk.commands.authenticate({access_token:accessToken})
  return session
}

function open(token,denied) {
  presentation??=observePresentation()
  return mountWatch(watch,{token,status,denied,presentation})
}

function waiting() {
  status('offline','Reconnecting')
  message('Reconnecting to Discord…')
}

function disconnected() {
  status('offline','Disconnected')
  message('Open this Activity from an allowed Discord channel to watch Clungcraft.')
}

async function start() {
  if (location.origin!=='https://'+applicationId+'.discordsays.com' || window.parent===window) return disconnected()
  sdk=new DiscordSDK(applicationId,{disableConsoleLogOverride:true})
  await sdk.ready()
  watchSession({host:window,open,waiting,denied:disconnected,async authorize(signal) {
    try {return await exchange(signal)} catch (error) {
      // Respect an explicit SDK refusal, including rejected OAuth consent.
      if (error?.code>=4000 && error.code!==RPCErrorCodes.INVALID_TOKEN) return
      throw error
    }
  }})
}
void start().catch(disconnected)
