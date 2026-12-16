import {loadoutMarkup,renderLoadout} from './watch-loadout.mjs'
import Hls,{FetchLoader} from 'hls.js/light'

const icon=path=>`<svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.8"><path d="${path}"/></svg>`
const panels={hud:'Mission','vote-panel':'Vote','ask-panel':'Ask','planner-panel':'Planner'}
const template=`
  <div class="broadcast unavailable">
    <div class="player">
      <div class="scene">
        <video muted playsinline autoplay aria-label="Clungus's first-person Minecraft view"></video>
        ${loadoutMarkup}
        <div class="video-alert" role="status"><span></span><button class="button" hidden>Play video</button></div>
      </div>
      <div class="watch-controls">
        <div class="vitals" id="vitals">
          <span role="img" title="Health">${icon('M12 21 3.6 12.4C-2.5 5.4 7-1 12 6 17-1 26.5 5.4 20.4 12.4Z')}<span id="hp"></span></span>
          <span role="img" title="Food">${icon('M12 8C4 3 0 13 8 21Q10 22 12 21Q14 22 16 21C24 13 20 3 12 8ZM12 8Q12 2 17 2Q17 6 12 8')}<span id="food"></span></span>
          <span id="air"></span>
          <span id="world-time"></span>
        </div>
        <button id="gear-toggle" hidden aria-label="Hide inventory overlay" aria-pressed="true" title="Hide inventory overlay">${icon('M3 4H21V20H3ZM3 12H21M9 4V20M15 4V20')}</button>
        <button id="hud-toggle" aria-controls="sidebar" aria-expanded="true" aria-label="Hide sidebar">${icon('M3 5H21V19H3ZM15 5V19')}</button>
        <button id="watch-pip" aria-label="Picture in picture" hidden>${icon('M2 4H22V20H2ZM12 11H19V17H12Z')}</button>
        <button id="expand" aria-label="Full screen" title="Full screen">${icon('M4 9V4H9M15 4H20V9M20 15V20H15M9 20H4V15')}</button>
      </div>
      <div class="goal">
        <div id="goal-label"></div>
        <div class="goal-copy" tabindex="0" role="group" aria-labelledby="goal-label">
          <strong id="subgoal"></strong>
          <p id="focus"></p>
        </div>
      </div>
    </div>
    <aside id="sidebar" aria-label="Clungcraft details">
      <div class="panel-tabs" role="tablist" aria-label="Live stream panels" hidden>
        ${Object.entries(panels).map(([id,label])=>`
          <button role="tab" id="${id}-tab" aria-controls="${id}" aria-selected="${id==='hud'}" tabindex="${id==='hud'?0:-1}">${label}${id==='vote-panel'?' <span id="vote-clock"></span>':''}</button>`).join('')}
      </div>
      <div class="hud watch-panel" id="hud" aria-label="Mission, inventory and actions" tabindex="0">
        <div class="hud-message">Waiting for mission…</div>
        <header><span id="mission-status"></span><span id="turn"></span></header>
        <h1 id="mission"></h1>
        <div class="target"><span></span><progress aria-label="Items gathered"></progress></div>
        <details class="agenda" open><summary>Plan <span id="plan-count"></span></summary><ol id="checklist"></ol></details>
        <div class="queue"><h2>Action queue</h2><ol id="queue"></ol></div>
        <section class="inventory" id="inventory" aria-label="Inventory" hidden>
          <button id="bag-toggle" aria-expanded="false" aria-controls="bag">Inventory <span></span></button>
          <ul id="bag"></ul>
        </section>
        <div class="history"><h2>Recent actions</h2><ol id="recent"></ol></div>
        <footer id="telemetry"></footer>
      </div>
      ${Object.keys(panels).slice(1).map(id=>`<div class="watch-panel" role="tabpanel" id="${id}" aria-labelledby="${id}-tab" tabindex="0" hidden></div>`).join('')}
    </aside>
  </div>`

const states={done:'Done',active:'Active',pending:'Pending',blocked:'Blocked',queued:'Queued',running:'Running',succeeded:'Done',failed:'Failed',skipped:'Skipped',unknown:'Unknown'}
const terminal=new Set(['stopped','completed','paused','error'])

function rows(list,actions) {
  list.parentElement.hidden=!actions.length
  list.replaceChildren(...actions.map(action=>{
    const row=document.createElement('li')
    const name=document.createElement('span')
    const tag=document.createElement('small')
    name.textContent=action.label
    tag.textContent=states[action.status]||'Unknown'
    row.dataset.state=action.status
    row.append(name,tag)
    return row
  }))
}

// The collapsed inventory shows two items. Keep the held item first, then
// the current target and supplies relevant to the active objective.
export function inventoryRows({world,target,objective,currentGoal,goal}) {
  const bag=world?.inventory
  if (!bag || typeof bag!=='object' || Array.isArray(bag)) return
  const focus=new Set((objective || currentGoal || goal || '').toLowerCase().match(/[a-z0-9]+/g))
  function priority(id) {
    if (id===world.held) return 4
    if (id===target?.item) return 3
    if (id.split('_').some(word=>word.length>=3 && focus.has(word))) return 2
    return Number(/(_pickaxe|_ingot|^raw_iron|^diamond|^coal|^torch)$/.test(id))
  }
  return Object.entries(bag)
    .filter(([id,n])=>/^[a-z][a-z0-9_]*$/.test(id) && Number.isSafeInteger(n) && n>0)
    .sort(([a,x],[b,y])=>priority(b)-priority(a) || y-x || a.localeCompare(b))
    .map(([id,count])=>({name:id[0].toUpperCase()+id.slice(1).replaceAll('_',' '),count,held:id===world.held}))
}

function renderInventory(root,state) {
  const items=inventoryRows(state)
  root.hidden=!items
  if (!items) return
  const button=root.querySelector('button')
  button.disabled=items.length<=2
  button.firstElementChild.textContent=items.length ? items.length+(items.length===1?' type':' types') : 'Empty'
  root.querySelector('ul').replaceChildren(...items.map(({name,count,held})=>{
    const row=document.createElement('li')
    const label=document.createElement('span')
    const amount=document.createElement('small')
    label.textContent=name
    amount.textContent='×'+count
    row.append(label)
    if (held) {
      const hand=document.createElement('small')
      hand.textContent='Held'
      row.append(hand)
    }
    row.append(amount)
    return row
  }))
}

function render(root,state) {
  const get=id=>root.querySelector('#'+id)
  const {goal,currentGoal,objective,checklist=[],actions,recent,world,target,inference,status}=state
  get('mission-status').textContent=!terminal.has(status) && Date.now()-Date.parse(state.at)>75000 ? 'Stale' : status
  get('turn').textContent='Turn '+state.turn
  get('mission').textContent=goal
  const indicator=root.querySelector('.target')
  indicator.hidden=!target
  if (target) {
    indicator.firstElementChild.textContent=target.item.replaceAll('_',' ')+'  '+target.have+' / '+target.count
    indicator.lastElementChild.max=target.count
    indicator.lastElementChild.value=target.have
  }
  const viewerGoal=state.viewer && ['planning','active','retrying'].includes(state.viewer.status) && state.viewer.label
  const purpose=viewerGoal || objective || (currentGoal!==goal && currentGoal) || checklist.find(s=>s.status==='active')?.label || goal
  const focus=currentGoal && currentGoal!==goal && currentGoal!==purpose ? currentGoal : undefined
  get('goal-label').textContent=viewerGoal ? 'Viewer objective' : purpose ? 'Objective' : 'Current goal'
  const title=get('subgoal')
  const text=purpose || focus || 'Waiting for objective…'
  if (title.textContent!==text) {
    title.textContent=text
    title.title=text
    title.parentElement.scrollTop=0
  }
  get('focus').hidden=!purpose || !focus
  get('focus').textContent=purpose && focus ? 'Now · '+focus : ''
  renderInventory(get('inventory'),state)
  get('gear-toggle').hidden=!world?.loadout
  renderLoadout(root.querySelector('.game-hud'),world)
  get('plan-count').textContent=checklist.filter(step=>step.status==='done').length+' / '+checklist.length
  rows(get('checklist'),checklist)
  rows(get('queue'),actions)
  rows(get('recent'),recent.filter(a=>!actions.some(b=>a.turn===b.turn && a.index===b.index)).slice(0,6))
  get('vitals').hidden=!world
  if (world) {
    get('hp').textContent=world.hp
    get('hp').parentElement.setAttribute('aria-label','Health '+world.hp)
    get('food').textContent=world.food
    get('food').parentElement.setAttribute('aria-label','Food '+world.food)
    get('air').hidden=!(world.oxygen<20)
    get('air').textContent='Air '+world.oxygen
    get('world-time').textContent=world.time
  }
  get('telemetry').textContent=inference ? inference.input+' in · '+(inference.output??'–')+' out · '+inference.elapsedMs+' ms' : ''
}

const mediaPath=()=>new URL('api/watch/live/',document.baseURI).href

// Only the Activity creates a session. Native video.src cannot attach private
// headers, so an expired/missing grant must never fall back to native playback.
export function mountWatch(root,{token,status,denied,presentation}) {
  if (!token) throw new Error('Missing watch session')
  const live=mediaPath()
  const headers={Authorization:'Bearer '+token}
  return mountPlayer(root,{status,denied,presentation,live,headers,media:{
    xhrSetup(xhr,url) {
      if (!new URL(url).href.startsWith(live)) throw new Error('Unexpected media path')
      xhr.open('GET',url,true)
      xhr.setRequestHeader('Authorization',headers.Authorization)
    },
  }})
}

export function mountPublicWatch(root,status,onState) {
  const live=mediaPath()
  const presentation=new EventTarget()
  presentation.pip=false // No pending Discord layout event when this tab goes into the background.
  return mountPlayer(root,{status,onState,presentation,live,media:{
    loader:FetchLoader,
    fetchSetup({url},init) {
      if (!new URL(url).href.startsWith(live)) throw new Error('Unexpected media path')
      return new Request(url,{...init,credentials:'omit',redirect:'error'})
    },
  }})
}

function mountPlayer(root,{status,onState,denied,presentation,live,headers,media}) {
  root.innerHTML=template
  const find=selector=>root.querySelector(selector)
  const broadcast=find('.broadcast'), video=find('video')
  const warning=find('.video-alert'), play=find('.video-alert button')
  const toggle=find('#hud-toggle'), expand=find('#expand')
  const pip=find('#watch-pip')
  const anonymous=!headers
  const nativePip=()=>document.pictureInPictureElement===video || video.webkitPresentationMode==='picture-in-picture'
  const webkitFullscreen=anonymous && typeof video.webkitEnterFullscreen==='function'
  const lifetime=new AbortController()
  const listen=(target,event,fn)=>target.addEventListener(event,fn,{signal:lifetime.signal})
  if (anonymous) {
    find('.panel-tabs').hidden=false
    find('#hud').setAttribute('role','tabpanel')
    const tabs=[...root.querySelectorAll('[role=tab]')]
    function select(tab) {
      const bar=find('.panel-tabs')
      const top=bar.getBoundingClientRect().top
      // On mobile a long previous panel can leave the next one scrolled past its form.
      if (getComputedStyle(bar).position==='sticky' && find('#sidebar').getBoundingClientRect().top < top-1)
        window.scrollBy(0,find('#sidebar').getBoundingClientRect().top-top)
      for (const choice of tabs) {
        const active=choice===tab
        choice.setAttribute('aria-selected',String(active))
        choice.tabIndex=active ? 0 : -1
        find('#'+choice.getAttribute('aria-controls')).hidden=!active
      }
    }
    tabs.forEach((tab,i)=>{
      listen(tab,'click',()=>select(tab))
      listen(tab,'keydown',event=>{
        const next={Home:0,End:tabs.length-1,ArrowRight:(i+1)%tabs.length,ArrowLeft:(i+tabs.length-1)%tabs.length}[event.key]
        if (!Number.isInteger(next)) return
        event.preventDefault()
        select(tabs[next])
        tabs[next].focus()
      })
    })
  }
  function label(button,text) {
    button.title=text
    button.setAttribute('aria-label',text)
  }
  function overlay(hide) {
    presentation.hideHud=hide
    broadcast.classList.toggle('clean',hide)
    label(toggle,hide?'Show sidebar':'Hide sidebar')
    toggle.setAttribute('aria-expanded',String(!hide))
  }
  const gearToggle=find('#gear-toggle')
  function showGear(visible) {
    broadcast.classList.toggle('no-gear',!visible)
    gearToggle.setAttribute('aria-pressed',String(visible))
    label(gearToggle,(visible?'Hide':'Show')+' inventory overlay')
  }
  let visible=true
  try { visible=localStorage.getItem('clungcraft.gear')!=='off' } catch {}
  showGear(visible)
  listen(gearToggle,'click',()=>{
    visible=!visible
    showGear(visible)
    try { localStorage.setItem('clungcraft.gear',visible?'on':'off') } catch {}
  })
  overlay(!!presentation.hideHud)
  listen(toggle,'click',()=>overlay(!presentation.hideHud))
  const bag=find('#bag-toggle')
  listen(bag,'click',()=>bag.setAttribute('aria-expanded',String(bag.getAttribute('aria-expanded')!=='true')))
  expand.hidden=!document.fullscreenEnabled && !webkitFullscreen
  listen(expand,'click',async()=>{
    try {
      if (document.fullscreenElement) await document.exitFullscreen()
      else if (document.fullscreenEnabled) await broadcast.requestFullscreen()
      else if (webkitFullscreen) video.webkitEnterFullscreen()
    } catch {expand.hidden=true}
  })
  listen(document,'fullscreenchange',()=>{label(expand,document.fullscreenElement?'Exit full screen':'Full screen')})

  if (anonymous) {
    const standard=document.pictureInPictureEnabled && video.requestPictureInPicture
    listen(video,'loadedmetadata',()=>{
      pip.hidden=!(standard || video.webkitSupportsPresentationMode?.('picture-in-picture'))
    })
    listen(pip,'click',async()=>{
      try {
        if (document.pictureInPictureElement===video) await document.exitPictureInPicture()
        else if (standard) await video.requestPictureInPicture()
        else video.webkitSetPresentationMode(nativePip()?'inline':'picture-in-picture')
      } catch {pip.hidden=true}
    })
  }
  let hls,retry,watchdog,poll,controller,startTime,lastFrame
  let pending=[],shown
  function wait(message,manual=false) {
    status('offline','Waiting')
    warning.hidden=false
    warning.firstElementChild.textContent=message
    play.hidden=!manual
    broadcast.classList.remove('on-air')
  }
  function tryPlay() {
    const source=hls
    void video.play().catch(error=>{
      if (source===hls && error.name==='NotAllowedError') wait('Ready to watch.',true)
    })
  }
  listen(play,'click',()=>{play.hidden=true;startTime=performance.now();tryPlay()})
  function progress() {
    if (!hls || video.paused || video.readyState<2) return
    // Some clients keep sending timeupdate on a frozen image, others throttle
    // events in PiP. Only actual progress resets the stall deadline.
    const frame=video.getVideoPlaybackQuality?.().totalVideoFrames || video.currentTime
    if (frame===lastFrame) return
    lastFrame=frame
    startTime=performance.now()
    if (!warning.hidden) {
      status('live','Live')
      warning.hidden=true
      broadcast.classList.add('on-air')
    }
  }
  listen(video,'timeupdate',progress)
  function disconnect() {
    clearTimeout(retry)
    retry=undefined
    clearInterval(watchdog)
    const old=hls
    hls=undefined
    old?.destroy()
    broadcast.classList.remove('on-air')
    video.removeAttribute('src')
    video.load()
  }
  function retryVideo(delay=2500) {
    if (!hls) return
    disconnect()
    wait('Reconnecting to camera…')
    retry=setTimeout(connect,delay)
  }
  function nativePlayer() {
    const onError=()=>{if (video.error) retryVideo()}
    video.addEventListener('error',onError)
    return {
      destroy(){video.removeEventListener('error',onError)},
      get latency(){
        const ranges=video.seekable
        return ranges.length ? Math.max(0,ranges.end(ranges.length-1)-video.currentTime) : 0
      },
    }
  }
  function connect() {
    retry=undefined
    if (!active || away || hls || lifetime.signal.aborted) return
    const mse=Hls.isSupported()
    const native=anonymous && (!mse || 'webkitPresentationMode' in video) &&
      (video.canPlayType('application/vnd.apple.mpegurl') || video.canPlayType('application/x-mpegURL'))
    if (!mse && !native) {wait('This player needs a browser with H.264 MediaSource support.');return}
    wait('Connecting to camera…')
    const player=hls=native ? nativePlayer() : new Hls({enableWorker:false,liveSyncDurationCount:2,liveMaxLatencyDurationCount:5,
      maxBufferLength:6,backBufferLength:5,...media})
    startTime=performance.now()
    lastFrame=undefined
    watchdog=setInterval(()=>{
      if (hls!==player || !play.hidden) return
      progress()
      if (performance.now()-startTime>12000) retryVideo()
    },1500)
    if (native) {
      video.crossOrigin='anonymous'
      video.muted=true
      video.src=live+'index.m3u8'
      tryPlay()
      return
    }
    player.on(Hls.Events.ERROR,(_,data)=>{
      if (hls!==player) return
      const code=data.response?.code ?? data.networkDetails?.status
      if (denied && (code===401 || code===403)) void denied(code)
      else if (data.fatal) retryVideo()
    })
    // A restarted encoder can reuse segment names and start numbering at 0.
    // Rebuild the buffer when the playlist moves behind our previous live edge.
    let sequence
    player.on(Hls.Events.LEVEL_LOADED,(_,{details})=>{
      if (hls!==player) return
      if (details.endSN<sequence) retryVideo(0)
      sequence=details.endSN
    })
    player.on(Hls.Events.MANIFEST_PARSED,tryPlay)
    player.loadSource(live+'index.m3u8')
    player.attachMedia(video)
  }
  listen(video,'ended',()=>retryVideo())
  listen(window,'online',()=>{
    if (!active || away || !play.hidden) return
    if (retry!==undefined || video.readyState<2 || performance.now()-startTime>2500) {
      disconnect()
      connect()
    }
  })

  async function update(signal) {
    // Also support WebKit versions without AbortSignal.any.
    const request=new AbortController()
    const abort=()=>request.abort()
    signal.addEventListener('abort',abort,{once:true})
    const timeout=setTimeout(abort,5000)
    try {
      const response=await fetch(new URL('api/watch/state',document.baseURI),{
        headers,credentials:anonymous?'omit':'same-origin',redirect:'error',cache:'no-store',signal:request.signal,
      })
      if (signal.aborted) return
      if (denied && (response.status===401 || response.status===403)) {void denied(response.status);return}
      if (!response.ok) throw new Error()
      const state=await response.json()
      if (signal.aborted) return
      // Delay the live HUD by the measured HLS lag, keeping it aligned with
      // the camera rather than displaying a result before its action starts.
      const now=performance.now()
      const latest=pending.at(-1)?.state??shown
      const reset=!latest || latest.runId!==state.runId || state.seq<latest.seq
      if (reset) {pending=[];shown=undefined}
      if (reset || latest.seq!==state.seq) {
        pending.push({state,received:now})
      }
      const lag=Math.min(5,hls?.latency||0)*1000
      while (pending.length && (!shown || now-pending[0].received>=lag)) shown=pending.shift().state
      if (shown) {
        broadcast.classList.remove('unavailable')
        render(root,shown)
        onState?.(shown)
      }
    } catch {
      if (signal.aborted) return
      broadcast.classList.add('unavailable')
      find('#telemetry').textContent='Waiting for mission'
      pending=[];shown=undefined
      onState?.()
    } finally {
      clearTimeout(timeout)
      signal.removeEventListener('abort',abort)
    }
    poll=setTimeout(()=>void update(signal),shown && !presentation.hot ? 500 : 2000)
  }
  function stopHud() {
    controller?.abort()
    controller=undefined
    clearTimeout(poll)
    pending=[];shown=undefined
    onState?.()
    broadcast.classList.add('unavailable')
  }

  // Keep the HLS decoder attached across layout changes. Discord can hide the
  // document just before announcing PiP, so allow the host a short transition.
  let active=false,away=false,suspend
  function stop() {
    clearTimeout(suspend)
    suspend=undefined
    active=false
    stopHud()
    disconnect()
  }
  function layout() {
    if (away) return
    const {innerWidth:w,innerHeight:h}=window
    const small=w>0 && h>0 && h<=560
    const gameOnly=presentation.pip || (!anonymous && small)
    const floating=nativePip()
    label(pip,floating?'Exit picture in picture':'Picture in picture')
    pip.setAttribute('aria-pressed',String(floating))
    broadcast.classList.toggle('game-only',gameOnly)
    // A focused Activity should pause in the background even on a small phone.
    // Fall back to viewport size only until the SDK reports a layout mode.
    if (document.hidden && !(presentation.pip ?? small) && !floating) {
      suspend??=setTimeout(stop,750)
      return
    }
    clearTimeout(suspend)
    suspend=undefined
    if (!active) {
      active=true
      connect()
    } else if (video.paused && video.readyState>=2 && play.hidden) tryPlay()
    if (gameOnly || (floating && document.hidden)) {
      if (controller) stopHud()
    } else if (!controller) {
      controller=new AbortController()
      void update(controller.signal)
    }
  }
  listen(presentation,'change',layout)
  listen(window,'resize',layout)
  listen(document,'visibilitychange',layout)
  listen(video,'enterpictureinpicture',layout)
  listen(video,'leavepictureinpicture',layout)
  listen(video,'webkitpresentationmodechanged',layout)
  listen(window,'pagehide',()=>{away=true;stop()})
  listen(window,'pageshow',()=>{away=false;layout()})
  layout()
  return ()=>{lifetime.abort();stop()}
}
