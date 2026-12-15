import Hls from 'hls.js/light'

const template=`
  <div class="broadcast">
    <div class="scene">
      <video muted playsinline autoplay aria-label="Clungus's first-person Minecraft view"></video>
      <div class="video-alert" role="status"><span></span><button class="button" hidden>Play video</button></div>
      <aside class="hud" id="hud" aria-label="Mission and actions">
        <header><span id="mission-status"></span><span id="turn"></span></header>
        <h1 id="mission"></h1>
        <div class="target"><span></span><progress aria-label="Items gathered"></progress></div>
        <div class="goal"><h2 id="goal-label"></h2><strong id="subgoal"></strong><p id="focus"></p></div>
        <details class="agenda" open><summary>Plan <span id="plan-count"></span></summary><ol id="checklist"></ol></details>
        <div class="queue"><h2>Action queue</h2><ol id="queue"></ol></div>
        <div class="history"><h2>Recent</h2><ol id="recent"></ol></div>
      </aside>
      <div class="vitals" id="vitals"></div>
    </div>
    <div class="watch-controls">
      <span class="stream-title"><span class="dot"></span>Clungcraft</span>
      <span id="telemetry"></span>
      <button class="button" id="hud-toggle" aria-controls="hud vitals" aria-expanded="true">Hide overlay</button>
      <button class="button" id="expand">Full screen</button>
    </div>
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
  const purpose=objective && objective!==goal ? objective : undefined
  const focus=currentGoal && currentGoal!==goal && currentGoal!==purpose ? currentGoal : undefined
  get('subgoal').parentElement.hidden=!purpose && !focus
  get('goal-label').textContent=purpose ? 'Objective' : 'Current goal'
  get('subgoal').textContent=purpose || focus || ''
  get('focus').hidden=!purpose || !focus
  get('focus').textContent=purpose && focus ? 'Now · '+focus : ''
  get('plan-count').textContent=checklist.filter(step=>step.status==='done').length+' / '+checklist.length
  rows(get('checklist'),checklist)
  rows(get('queue'),actions)
  rows(get('recent'),recent.filter(a=>!actions.some(b=>a.turn===b.turn && a.index===b.index)).slice(0,2))
  get('vitals').hidden=!world
  if (world) {
    get('vitals').textContent='HP '+world.hp+'   Food '+world.food+(world.oxygen<20?'   Air '+world.oxygen:'')+'   '+world.time
  }
  get('telemetry').textContent=inference ? inference.input+' in · '+(inference.output??'–')+' out · '+inference.elapsedMs+' ms' : ''
}

export function mountWatch(root,{token,status,denied,presentation}) {
  root.innerHTML=template
  const find=selector=>root.querySelector(selector)
  const broadcast=find('.broadcast'), video=find('video')
  const warning=find('.video-alert'), play=find('.video-alert button')
  const toggle=find('#hud-toggle'), expand=find('#expand')
  const live=new URL('api/watch/live/',document.baseURI)
  const headers={Authorization:'Bearer '+token}
  const lifetime=new AbortController()
  const listen=(target,event,fn)=>target.addEventListener(event,fn,{signal:lifetime.signal})
  function overlay(hide) {
    presentation.hideHud=hide
    broadcast.classList.toggle('clean',hide)
    toggle.textContent=hide?'Show overlay':'Hide overlay'
    toggle.setAttribute('aria-expanded',String(!hide))
  }
  overlay(!!presentation.hideHud)
  listen(toggle,'click',()=>overlay(!presentation.hideHud))
  expand.hidden=!document.fullscreenEnabled
  listen(expand,'click',async()=>{
    try {
      if (document.fullscreenElement) await document.exitFullscreen()
      else await broadcast.requestFullscreen()
    } catch {expand.hidden=true}
  })
  listen(document,'fullscreenchange',()=>{expand.textContent=document.fullscreenElement?'Exit full screen':'Full screen'})

  // Keep the studio session in memory and restrict it to the gateway path.
  // Native video.src playback cannot attach authorization headers to segments.
  function xhrSetup(xhr,url) {
    if (!url.startsWith(live.href)) throw new Error('Unexpected media path')
    xhr.open('GET',url,true)
    xhr.setRequestHeader('Authorization',headers.Authorization)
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
  function connect() {
    retry=undefined
    if (!active || away || hls || lifetime.signal.aborted) return
    if (!Hls.isSupported()) {wait('This player needs a browser with H.264 MediaSource support.');return}
    wait('Connecting to camera…')
    const player=hls=new Hls({enableWorker:false,liveSyncDurationCount:2,liveMaxLatencyDurationCount:5,
      maxBufferLength:6,backBufferLength:5,xhrSetup})
    player.on(Hls.Events.ERROR,(_,data)=>{
      if (hls!==player) return
      const code=data.response?.code ?? data.networkDetails?.status
      if (code===401 || code===403) void denied(code)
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
    player.loadSource(live.href+'index.m3u8')
    player.attachMedia(video)
    startTime=performance.now()
    lastFrame=undefined
    watchdog=setInterval(()=>{
      if (hls!==player || !play.hidden) return
      progress()
      if (performance.now()-startTime>12000) retryVideo()
    },1500)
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
    try {
      const response=await fetch(new URL('api/watch/state',document.baseURI),{
        headers,redirect:'error',cache:'no-store',signal:AbortSignal.any([signal,AbortSignal.timeout(5000)]),
      })
      if (signal.aborted) return
      if (response.status===401 || response.status===403) {void denied(response.status);return}
      if (!response.ok) throw new Error()
      const state=await response.json()
      if (signal.aborted) return
      // Delay the live HUD by the measured HLS lag, keeping it aligned with
      // the camera rather than displaying a result before its action starts.
      const now=performance.now()
      const latest=pending.at(-1)?.state??shown
      if (latest?.runId!==state.runId) pending=[]
      if (latest?.runId!==state.runId || latest.seq!==state.seq) {
        pending.push({state,received:now})
      }
      const lag=Math.min(5,hls?.latency||0)*1000
      while (pending.length && (!shown || now-pending[0].received>=lag)) shown=pending.shift().state
      if (shown) {
        broadcast.classList.remove('unavailable')
        render(root,shown)
      }
    } catch {
      if (signal.aborted) return
      broadcast.classList.add('unavailable')
      find('#telemetry').textContent='Waiting for mission'
      pending=[];shown=undefined
    }
    poll=setTimeout(()=>void update(signal),shown && !presentation.hot ? 500 : 2000)
  }
  function stopHud() {
    controller?.abort()
    controller=undefined
    clearTimeout(poll)
    pending=[];shown=undefined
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
    const gameOnly=presentation.pip || small
    const nativePip=document.pictureInPictureElement===video
    broadcast.classList.toggle('game-only',gameOnly)
    // A focused Activity should pause in the background even on a small phone.
    // Fall back to viewport size only until the SDK reports a layout mode.
    if (document.hidden && !(presentation.pip ?? small) && !nativePip) {
      suspend??=setTimeout(stop,750)
      return
    }
    clearTimeout(suspend)
    suspend=undefined
    if (!active) {
      active=true
      connect()
    } else if (video.paused && video.readyState>=2 && play.hidden) tryPlay()
    if (gameOnly || nativePip) {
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
  listen(window,'pagehide',()=>{away=true;stop()})
  listen(window,'pageshow',()=>{away=false;layout()})
  layout()
  return ()=>{lifetime.abort();stop()}
}
