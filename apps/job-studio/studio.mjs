import { preview } from './preview.mjs'

const byId=id=>document.getElementById(id)
const app=byId('app')
const params=new URLSearchParams(location.search)
const sample=params.get('preview')==='1'
const embedded=params.has('frame_id')
let sdk, token, room, selectedId, trace, selectedStep, control, updateTimer, noticeTimer
const watch=byId('watch'), switchView=byId('watch-switch')
let watching=false,watchOnly=false,closePlayer,lastRenewal=0
let jobs=[], filter='all', search='', older=false, reading=false, changingJob=false, limit=0
const jobStates={running:'Running',waiting:'Waiting',completed:'Completed',failed:'Failed',cancelled:'Cancelled',needs_attention:'Needs attention'}
const filters=[['all','All steps'],['tool','Tools'],['inference','Inference'],['failed','Errors']]
const number=new Intl.NumberFormat()
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))
const bad=step=>['failed','interrupted'].includes(step.outcome)||/^exit [1-9]/.test(step.outcome)
const tone=step=>step.outcome==='started'?'active':bad(step)?'bad':'good'
const active=job=>['running','waiting'].includes(job?.status)

function duration(ms) {
  if (typeof ms!=='number' || !Number.isFinite(ms)) return '—'
  if (ms<1000) return Math.round(ms)+' ms'
  const s=ms/1000
  if (s<60) return s.toFixed(s<10?1:0)+' s'
  const minutes=Math.floor(s/60),seconds=Math.floor(s%60)
  if (minutes<60) return minutes+'m '+seconds+'s'
  return Math.floor(minutes/60)+'h '+minutes%60+'m'
}

function bytes(value) {
  if (value<1024) return number.format(value)+' B'
  if (value<1024*1024) return (value/1024).toFixed(1)+' KiB'
  return (value/(1024*1024)).toFixed(1)+' MiB'
}

function shortTitle(job) {
  const first=job.objective.split('\n')[0].trim()
  return first.length>106 ? first.slice(0,106).replace(/\s+\S*$/,'')+'…' : first
}

function status(kind,label) {
  byId('connection').className='connection '+kind
  byId('connection-label').textContent=label
}

function showNotice(message) {
  const notice=byId('notice')
  notice.textContent=message
  notice.hidden=false
  clearTimeout(noticeTimer)
  noticeTimer=setTimeout(()=>{notice.hidden=true},4600)
}

function landing(title,message,previewLink=true) {
  clearInterval(updateTimer)
  showJobs()
  switchView.hidden=true
  app.removeAttribute('aria-busy')
  app.innerHTML=`<div class="state"><h1>${esc(title)}</h1><p>${esc(message)}</p>
    ${previewLink?'<a class="button primary" href="?preview=1">Open sample jobs</a>':''}</div>`
}

function showJobs() {
  unmountWatch()
  watching=false
  watch.hidden=true
  app.hidden=false
  switchView.setAttribute('aria-expanded','false')
  switchView.textContent='Watch Clungcraft'
  document.querySelector('.brand-product').textContent='Job Status'
}

function unmountWatch() {
  closePlayer?.()
  closePlayer=undefined
  watch.replaceChildren()
}

async function openWatch() {
  watching=true
  app.hidden=true
  watch.hidden=false
  switchView.setAttribute('aria-expanded','true')
  switchView.textContent='Job status'
  document.querySelector('.brand-product').textContent='Clungcraft'
  status('','Connecting')
  try {
    const {mountWatch}=await import(new URL('watch.js',document.baseURI).href)
    if (watching && !closePlayer) closePlayer=mountWatch(watch,{token,status,denied:watchDenied})
  } catch {
    status('offline','Unavailable')
    watch.textContent='Unable to load the video player. Reopen this Activity to try again.'
  }
}

switchView.addEventListener('click',()=>{
  if (watching) {showJobs();void refresh()}
  else void openWatch()
})

async function authorize(applicationId) {
  const {code}=await sdk.commands.authorize({client_id:applicationId,response_type:'code',state:crypto.randomUUID(),prompt:'none',scope:['identify']})
  const data=await api('session',{code,channelId:sdk.channelId,guildId:sdk.guildId})
  await sdk.commands.authenticate({access_token:data.accessToken})
  token=data.session;room=data.room;watchOnly ||= data.watchOnly
  switchView.hidden=!data.canWatch || watchOnly
  return data.canWatch
}

async function watchDenied(code) {
  if (!watching || !token) return
  token=undefined
  unmountWatch()
  status('offline','Reconnecting')
  switchView.hidden=true
  // The gateway session expires after at most an hour. Renew through Discord,
  // never by storing a reusable credential in the browser.
  if (code===401 && Date.now()-lastRenewal>30_000) {
    lastRenewal=Date.now()
    try {
      const {applicationId}=await api('config')
      if (await authorize(applicationId)) return openWatch()
    } catch {}
  }
  status('offline','Disconnected')
  landing('Disconnected','Reopen the Activity in an allowed Discord channel to reconnect.',false)
}

async function api(path, payload) {
  const response=await fetch(new URL('api/'+path,document.baseURI),{
    ...(payload && {method:'POST',body:JSON.stringify(payload)}),
    headers:{...(payload && {'content-type':'application/json'}),...(token && {authorization:'Bearer '+token})},
  })
  const data=await response.json()
  if (!response.ok) throw Object.assign(new Error(data.error||'Unable to load job status.'),{status:response.status})
  return data
}

function shell(){
  app.removeAttribute('aria-busy')
  app.innerHTML=`<div class="layout"><aside class="sidebar" aria-label="Jobs"><div class="sidebar-top">
    <h2>Jobs</h2><p class="room-label" id="room-label"></p><input type="search" id="search" class="job-search" placeholder="Search jobs" aria-label="Search jobs"></div>
    <nav class="job-nav" id="job-list" aria-label="Recent jobs"></nav></aside>
    <div class="main" id="workspace"></div></div>`
  byId('search').addEventListener('input',event=>{search=event.target.value;renderList()})
  byId('job-list').addEventListener('click',event=>{
    const button=event.target.closest('[data-job]')
    if (button) void selectJob(button.dataset.job)
  })
  byId('workspace').addEventListener('click',event=>{
    const button=event.target.closest('[data-action]')
    if (!button) return
    const action=button.dataset.action
    if (action==='filter') {filter=button.dataset.value;renderTrace();byId('filter-'+filter)?.focus()}
    if (action==='step') {
      selectedStep=Number(button.dataset.value)
      renderTrace()
      byId('step-'+selectedStep)?.focus()
    }
    if (action==='older'||action==='latest') void page(action)
    if (action==='steer'||action==='stop') openControl(action)
    if (action==='discord') void openDiscord()
  })
}

function renderList() {
  byId('room-label').textContent='#'+(room.channelName??'jobs')
  const visible=jobs.filter(job=>job.objective.toLowerCase().includes(search.trim().toLowerCase()))
  const nav=byId('job-list')
  const currentFocus=nav.contains(document.activeElement)?document.activeElement.dataset.job:undefined
  nav.innerHTML=visible.map(job=>`<button class="job-link" data-job="${esc(job.id)}" aria-current="${job.id===selectedId}">
    <span class="dot status-${esc(job.status)}"></span><span><span class="job-title">${esc(shortTitle(job))}</span>
    <span class="job-meta">${esc(jobStates[job.status]??job.status)}</span></span></button>`).join('')||
    `<div class="empty">${search?'No matching jobs.':'No jobs in this channel yet.'}</div>`
  if (currentFocus) [...nav.children].find(button=>button.dataset.job===currentFocus)?.focus({preventScroll:true})
}

function renderJob() {
  const job=jobs.find(j=>j.id===selectedId)
  const workspace=byId('workspace')
  if (!job) {
    workspace.innerHTML='<div class="state"><h1>No jobs here yet</h1><p>Open the Activity in a progress thread to follow its job, or start a job in this channel.</p></div>'
    return
  }
  if (!byId('hero')) workspace.innerHTML=`<section class="hero" id="hero" aria-label="Job status"></section>
    <section class="trace-metrics" id="trace-metrics" aria-label="Time in displayed steps" hidden></section>
    <div class="work"><section class="panel" aria-labelledby="trace-title"><div class="panel-heading">
    <h2 id="trace-title">Execution trace</h2><span class="count" id="step-count"></span></div>
    <div class="filters" id="trace-filters" aria-label="Filter trace"></div><ol class="trace-list" id="trace-list"></ol><div class="pagination" id="trace-pages" hidden></div>
    </section><aside class="panel" aria-labelledby="inspect-title"><div class="panel-heading"><h2 id="inspect-title">Step details</h2></div>
    <div class="inspection" id="step-detail"></div><details class="objective-details" id="objective-details"><summary>Full objective</summary><p id="full-objective"></p></details></aside></div>`
  const hero=byId('hero')
  const actionFocus=hero.contains(document.activeElement)?document.activeElement.dataset.action:undefined
  const updated=new Date(job.updatedAt)
  hero.innerHTML=`<div class="hero-meta"><span class="status status-${esc(job.status)}"><span class="dot"></span>${esc(jobStates[job.status]??job.status)}</span>
    <span class="hero-time" title="${esc(updated.toLocaleString())}">${esc(updated.toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'}))} local</span></div>
    <h1>${esc(shortTitle(job))}</h1><p class="hero-phase">${esc(job.detail||'Preparing the job.')}</p>
    <div class="hero-footer"><div class="buttons">
      ${active(job)&&job.canControl?'<button class="button primary" data-action="steer">Steer job</button><button class="button danger" data-action="stop">Stop</button>':''}
      ${sample?'':'<button class="button" data-action="discord">View in Discord <span aria-hidden="true">↗</span></button>'}
    </div></div>`
  if (actionFocus) hero.querySelector('[data-action="'+actionFocus+'"]')?.focus({preventScroll:true})
  byId('full-objective').textContent=job.objective
  renderTrace()
}

function inspect(step) {
  const detail=byId('step-detail')
  if (!step) {detail.innerHTML='<p class="empty">Select a step to inspect its receipt.</p>';return}
  const facts=[['Status',step.outcome==='started'?'In progress':step.outcome],
    ['Started',step.startedAt && new Date(step.startedAt).toLocaleTimeString()],
    ['Elapsed',step.elapsedMs!==undefined && duration(step.elapsedMs)],
    ['Model',step.model],['Input tokens',step.inputTokens!==undefined && number.format(step.inputTokens)],
    ['Output tokens',step.outputTokens!==undefined && number.format(step.outputTokens)],
    ['Output size',step.outputBytes!==undefined && bytes(step.outputBytes)],['Exit code',step.exitCode]]
  detail.innerHTML=`<h3>${step.step?'Step '+step.step:step.kind==='inference'?'Inference':'Tool receipt'}</h3>
    <pre class="command">${esc(step.command)}</pre><dl class="properties">${facts.filter(([,v])=>v!==undefined&&v!==false&&v!=='')
      .map(([label,value])=>`<div class="property"><dt>${esc(label)}</dt><dd>${esc(value)}</dd></div>`).join('')}</dl>`
}

function renderTrace() {
  const rows=byId('trace-list')
  if (!rows) return
  const steps=trace?.steps??[]
  const metrics=byId('trace-metrics')
  const modelMs=steps.reduce((ms,step)=>ms+(step.kind==='inference'?(step.elapsedMs??0):0),0)
  const toolMs=steps.reduce((ms,step)=>ms+(step.kind==='tool'?(step.elapsedMs??0):0),0)
  const errors=steps.filter(bad).length
  metrics.hidden=modelMs+toolMs===0
  if (!metrics.hidden) {
    const percent=100*modelMs/(modelMs+toolMs)
    metrics.innerHTML=`<span class="metric-label">Time in displayed steps</span>
      <div class="time-breakdown"><div class="time-bar" aria-hidden="true"><span style="width:${percent}%"></span></div>
      <span class="time-value model-time"><i aria-hidden="true"></i> Inference <b>${duration(modelMs)}</b></span>
      <span class="time-value tool-time"><i aria-hidden="true"></i> Tools <b>${duration(toolMs)}</b></span></div>
      <span class="metric-errors ${errors?'has-errors':''}">${errors} ${errors===1?'error':'errors'}</span>`
  }
  const visible=steps.filter(step=>filter==='all'||(filter==='failed'?bad(step):step.kind===filter)).toReversed()
  const visibleSelection=visible.find(step=>step.eventId===selectedStep)??visible[0]
  selectedStep=visibleSelection?.eventId
  byId('step-count').textContent=trace?visible.length+(visible.length===1?' step':' steps'):''
  byId('trace-filters').innerHTML=filters.map(([value,label])=>`<button id="filter-${value}" class="filter" data-action="filter" data-value="${value}" aria-pressed="${value===filter}">${label}</button>`).join('')
  const focused=rows.contains(document.activeElement)?document.activeElement.id:undefined
  rows.innerHTML=visible.map(step=>`<li><button id="step-${step.eventId}" class="trace-row" data-action="step" data-value="${step.eventId}" aria-pressed="${step.eventId===selectedStep}">
    <span class="trace-icon ${step.kind==='inference'?'inference':''} ${bad(step)?'bad':''}" aria-hidden="true">${step.kind==='inference'?'◇':'›_'}</span>
    <span><span class="step-command">${esc(step.command)}</span><span class="step-meta">${step.step?'Step '+step.step+' · ':''}${step.kind==='inference'?'Model':'Tool'}</span></span>
    <span class="step-tail"><span class="step-duration">${esc(duration(step.elapsedMs))}</span>
    <span class="step-outcome ${tone(step)}">${esc(step.outcome==='started'?'Running':step.outcome)}</span></span></button></li>`).join('') ||
    `<li class="empty">${trace?(steps.length?'No steps match this filter.':'No steps have been recorded yet.'):'Loading trace…'}</li>`
  if (focused) byId(focused)?.focus({preventScroll:true})
  const pages=byId('trace-pages')
  pages.hidden=!(older||trace?.older||trace?.previousRun)
  pages.innerHTML=`${(trace?.older||trace?.previousRun)?'<button class="button" data-action="older">Older steps</button>':''}
    ${older?'<button class="button" data-action="latest">Back to live</button>':''}`
  inspect(visibleSelection)
}

async function traceFor(job,run,before) {
  if (sample) return preview.traces[job]
  const query=new URLSearchParams({job})
  if (run) query.set('run',run)
  if (before!==undefined) query.set('before',String(before))
  return api('trace?'+query)
}

async function selectJob(job) {
  if (job===selectedId && trace) return
  changingJob=true
  selectedId=job
  filter='all';older=false;trace=undefined;selectedStep=undefined
  renderList();renderJob()
  try {
    const data=await traceFor(job)
    if (selectedId===job) {trace=data;renderTrace()}
  } catch (error) { showNotice(error.message) }
  finally {if (selectedId===job) changingJob=false}
}

async function page(action) {
  if (reading || changingJob) return
  reading=true
  const job=selectedId
  try {
    const previous=action==='older' && trace.older===undefined
    const data=await traceFor(job,action==='older'?(previous?trace.previousRun:trace.runId):undefined,
      action==='older'&&!previous?trace.older:undefined)
    if (selectedId===job) {trace=data;older=action==='older';selectedStep=undefined;renderTrace()}
  } catch (error) {showNotice(error.message)}
  finally {reading=false}
}

async function refresh() {
  if (watching || reading || changingJob || document.visibilityState==='hidden') return
  reading=true
  const job=selectedId
  try {
    const data=await api('jobs')
    if (watching) return
    const changed=JSON.stringify(data.jobs)!==JSON.stringify(jobs)
    jobs=data.jobs;room=data.room
    if (changed) {
      renderList()
      renderJob()
    }
    if (!jobs.some(j=>j.id===selectedId) && jobs[0]) {await selectJob(jobs[0].id);return}
    if (job && selectedId===job && !older && !changingJob && (changed||active(jobs.find(j=>j.id===job))||!trace)) {
      const data=await traceFor(job)
      if (selectedId===job && !changingJob) {
        if (trace?.runId!==data.runId) selectedStep=undefined
        if (JSON.stringify(data)!==JSON.stringify(trace)) {trace=data;renderTrace()}
      }
    }
    if (!watching) status('live','Live')
  } catch (error) {
    if (watching) return
    if (error.status===401||error.status===403) {
      clearInterval(updateTimer)
      token=undefined
      status('offline','Disconnected')
      landing('Disconnected',error.message,false)
    } else status('offline','Reconnecting')
  } finally {reading=false}
}

async function openDiscord() {
  const job=jobs.find(j=>j.id===selectedId)
  if (!sdk || !job) return
  const url='https://discord.com/channels/'+sdk.guildId+'/'+sdk.channelId
  try {await sdk.commands.openExternalLink({url})} catch {showNotice('Could not open the Discord thread.')}
}

function openControl(action) {
  const job=jobs.find(j=>j.id===selectedId)
  if (!job?.canControl) return
  control={action,job:job.id,requestId:crypto.randomUUID()}
  const steer=action==='steer'
  byId('control-title').textContent=steer?'Steer this job':'Stop this job?'
  byId('control-caption').textContent=steer?'Send a new direction to the active worker.':'Clungus will cancel the active run. Its completed steps will stay available here.'
  byId('direction-label').hidden=byId('direction').hidden=!steer
  byId('direction').value=''
  byId('direction').required=steer
  byId('control-error').hidden=true
  byId('submit-control').textContent=steer?'Send direction':'Stop job'
  byId('submit-control').className='button primary'+(steer?'':' danger')
  byId('control').showModal()
  ;(steer?byId('direction'):byId('cancel-control')).focus()
}

for (const id of ['cancel-control','close-control']) byId(id).addEventListener('click',()=>byId('control').close())
byId('control-form').addEventListener('submit',async event=>{
  event.preventDefault()
  const button=byId('submit-control')
  button.disabled=true
  const {job,...input}=control
  try {
    const result=sample?{result:input.action==='steer'?'Sample direction sent.':'Sample stop requested.'}:
      await api('control?'+new URLSearchParams({job}),{...input,text:byId('direction').value})
    byId('control').close()
    showNotice(result.result)
    if (!sample) void refresh()
  } catch (error) {
    const failure=byId('control-error')
    failure.textContent=error.message
    failure.hidden=false
  } finally {button.disabled=false}
})

async function main() {
  if (sample) {
    room=preview.room;jobs=preview.jobs
    status('preview','Sample data')
  } else {
    if (!embedded) {
      status('offline','Discord Activity')
      landing('Job status','Open BigClungus from the Discord App Launcher to see live jobs.')
      return
    }
    const config=await api('config')
    if (!config.enabled) {
      status('offline','Setup needed')
      landing('Connect to Discord','Discord authorization for this Activity is still being configured.')
      return
    }
    const {DiscordSDK}=await import('@discord/embedded-app-sdk')
    sdk=new DiscordSDK(config.applicationId,{disableConsoleLogOverride:true})
    await sdk.ready()
    await authorize(config.applicationId)
    if (watchOnly) return openWatch()
    const response=await api('jobs')
    jobs=response.jobs;room=response.room
    status('live','Live')
  }
  shell()
  const pick=jobs[0]
  if (pick) await selectJob(pick.id)
  else {renderList();renderJob()}
  if (!sample) updateTimer=setInterval(()=>void refresh(),4000)
  if (!switchView.hidden && !jobs.length) await openWatch()
}

main().catch(error=>{status('offline','Disconnected');landing('Couldn’t load job status',error.message)})
