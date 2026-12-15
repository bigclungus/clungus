import { preview } from './preview.mjs'

const byId=id=>document.getElementById(id)
const app=byId('app')
const params=new URLSearchParams(location.search)
const sample=params.get('preview')==='1'
let selectedId, trace, selectedStep, control, noticeTimer, section
let memories, selectedMemory, memoryDialog
let jobs=[], filter='all', search='', older=false, reading=false, changingJob=false, refreshing=false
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

function landing(title,message,dashboard) {
  app.removeAttribute('aria-busy')
  app.innerHTML=`<div class="state"><h1>${esc(title)}</h1><p>${esc(message)}</p>
    <div class="buttons">${dashboard?`<a class="button primary" href="${esc(dashboard)}">Open live dashboard ↗</a>`:''}
    <a class="button" href="?preview=1">View sample dashboard</a></div></div>`
}

async function api(path, payload) {
  const response=await fetch(new URL('api/'+path,document.baseURI),{
    ...(payload && {method:'POST',body:JSON.stringify(payload)}),
    headers:payload ? {'content-type':'application/json'} : undefined,
    cache:'no-store',
  })
  const data=await response.json()
  if (!response.ok) throw Object.assign(new Error(data.error||'Unable to load the dashboard.'),{status:response.status})
  return data
}

function shell(){
  app.removeAttribute('aria-busy')
  app.innerHTML=`<div class="layout"><aside class="sidebar" aria-label="Jobs"><div class="sidebar-top">
    <h2>Jobs</h2><input type="search" id="search" class="job-search" placeholder="Search jobs" aria-label="Search jobs"></div>
    <nav class="job-nav" id="job-list" aria-label="Recent jobs"></nav></aside>
    <div class="main" id="workspace"></div></div>`
  byId('search').value=search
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
  })
}

function renderList() {
  const visible=jobs.filter(job=>(job.objective+' '+(job.channel??'')+' '+(jobStates[job.status]??job.status)).toLowerCase().includes(search.trim().toLowerCase()))
  const nav=byId('job-list')
  const currentFocus=nav.contains(document.activeElement)?document.activeElement.dataset.job:undefined
  nav.innerHTML=visible.map(job=>`<button class="job-link" data-job="${esc(job.id)}" aria-current="${job.id===selectedId}">
    <span class="dot status-${esc(job.status)}"></span><span><span class="job-title">${esc(shortTitle(job))}</span>
    <span class="job-meta">${esc(job.stopping?'Stopping':jobStates[job.status]??job.status)}${job.channel?' · '+esc(job.channel):''}</span></span></button>`).join('')||
    `<div class="empty">${search?'No matching jobs.':'No jobs recorded yet.'}</div>`
  if (currentFocus) [...nav.children].find(button=>button.dataset.job===currentFocus)?.focus({preventScroll:true})
}

function renderJob() {
  const job=jobs.find(j=>j.id===selectedId)
  const workspace=byId('workspace')
  if (!job) {
    workspace.innerHTML='<div class="state"><h1>No jobs here yet</h1><p>Jobs started in Discord appear here.</p></div>'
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
  hero.innerHTML=`<div class="hero-meta"><span class="status status-${esc(job.status)}"><span class="dot"></span>${esc(job.stopping?'Stopping':jobStates[job.status]??job.status)}${job.channel?' · '+esc(job.channel):''}</span>
    <span class="hero-time" title="${esc(updated.toLocaleString())}">${esc(updated.toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'}))} local</span></div>
    <h1>${esc(shortTitle(job))}</h1><p class="hero-phase">${esc(job.detail||'Preparing the job.')}</p>
    <div class="hero-footer"><div class="buttons">
      ${active(job)&&job.canControl?'<button class="button primary" data-action="steer">Steer job</button><button class="button danger" data-action="stop">Stop</button>':''}
      ${job.discord?`<a class="button" href="${esc(job.discord)}" target="_blank" rel="noopener noreferrer">View in Discord ↗</a>`:''}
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
    if (selectedId===job) {trace=data;if (section==='jobs') renderTrace()}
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
    if (selectedId===job) {trace=data;older=action==='older';selectedStep=undefined;if (section==='jobs') renderTrace()}
  } catch (error) {showNotice(error.message)}
  finally {reading=false}
}

async function refreshJobs() {
  if (reading || changingJob) return
  reading=true
  const job=selectedId
  try {
    const data=sample ? preview : await api('jobs')
    if (section!=='jobs') return
    const changed=JSON.stringify(data.jobs)!==JSON.stringify(jobs)
    jobs=data.jobs
    if (!jobs.some(j=>j.id===selectedId)) {
      if (jobs[0]) {await selectJob(jobs[0].id);return}
      selectedId=undefined
    }
    if (changed || !byId('hero')) {renderList();renderJob()}
    if (!sample && job && selectedId===job && !older && (changed||active(jobs.find(j=>j.id===job))||!trace)) {
      const data=await traceFor(job)
      if (selectedId===job && !changingJob) {
        if (trace?.runId!==data.runId) selectedStep=undefined
        if (JSON.stringify(data)!==JSON.stringify(trace)) {
          trace=data
          if (section==='jobs') renderTrace()
        }
      }
    }
  } finally {reading=false}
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


const dateFormat=new Intl.DateTimeFormat(undefined,{dateStyle:'medium',timeStyle:'short'})
const when=value=>value?dateFormat.format(new Date(value)):'—'
const labels={chat:'Chat',job:'Jobs',vision:'Vision',maintenance:'Maintenance',
  memory:'Memory',persona:'Persona',follow_up:'Follow-up',research:'Research',fix:'Fix'}
const unitLabels={
  'clungus-gateway.service':'Discord gateway','clungus-worker.service':'Worker',
  'clungus-postgres.service':'Postgres','clungus-temporal.service':'Temporal',
  'clungus-tailscale.service':'Tailscale','clungus-relaypool.service':'RelayPool',
  'clungus-app-router.service':'App router','clungus-app-tunnel.service':'App tunnel',
}

function panel(title,content) {
  return `<section class="panel"><div class="panel-heading"><h2>${esc(title)}</h2></div>${content}</section>`
}

function stats(items) {
  return `<dl class="stat-grid">${items.map(([label,value])=>
    `<div><dt>${esc(label)}</dt><dd>${esc(value)}</dd></div>`).join('')}</dl>`
}

function table(headers,rows) {
  if (!rows.length) return '<p class="empty">Nothing to show.</p>'
  return `<div class="table-scroll"><table><thead><tr>${headers.map(label=>
    '<th scope="col">'+esc(label)+'</th>').join('')}</tr></thead><tbody>${rows.map(row=>
    '<tr>'+row.map(value=>'<td>'+esc(value)+'</td>').join('')+'</tr>').join('')}</tbody></table></div>`
}

function overview(data) {
  const count=(list,key,value)=>list.find(row=>row[key]===value)?.count??0
  const routes=data.inference?.flatMap(({role,routes})=>routes.map(route=>[
    labels[role],route.model,route.id,route.slots,route.effort??'Default',
    route.contextWindow?number.format(route.contextWindow):'Upstream',
  ]))
  return `<div class="dashboard"><div class="page-heading"><h1>Overview</h1><a class="button" href="#jobs">View jobs</a></div>
    ${stats([['Running jobs',count(data.jobs,'status','running')],['Waiting jobs',count(data.jobs,'status','waiting')],
      ['Queued Discord events',count(data.outbox,'state','pending')+count(data.outbox,'state','leased')],
      ['Parked Discord events',count(data.outbox,'state','parked')]])}
    <div class="dash-grid">
      ${panel('Services',data.services.length?`<ul class="service-list">${data.services.map(({unit,state,detail})=>
        `<li><span>${esc(unitLabels[unit]??unit)}</span><span class="service-state ${state==='active'?'healthy':'unhealthy'}">
          <span class="dot"></span>${esc(state)}${detail&&detail!==state?' · '+esc(detail):''}</span></li>`).join('')}</ul>`
        :'<p class="empty">Service status is unavailable.</p>')}
      ${panel('Job outcomes',table(['Status','Jobs'],data.jobs.map(row=>[jobStates[row.status]??row.status,row.count])))}
      ${panel('Inference routes',routes?table(['Role','Model','Route','Slots','Reasoning','Context'],routes):
        '<p class="empty">Inference configuration is unavailable.</p>')}
      ${panel('Operator holds',data.holds.length?table(['Scope','State','Since'],data.holds.map(row=>[
        row.scope,row.state,when(row.updatedAt)])):'<p class="empty">No holds in effect.</p>')}
    </div></div>`
}

function dreams(data) {
  const schedule=data.schedule
  return `<div class="dashboard"><div class="page-heading"><h1>Dreams</h1>
    ${schedule?`<button class="button" data-dream="${schedule.paused?'resume':'pause'}">${schedule.paused?'Resume':'Pause'} schedule</button>`:''}
    </div>
    ${schedule?stats([['Schedule',schedule.paused?'Paused':'Enabled'],['Next scheduled',schedule.paused?'—':when(schedule.next)],
      ['Last started',when(schedule.last)],['Active runs',schedule.running]]):'<p class="empty">Dream schedule is unavailable.</p>'}
    <div class="dash-grid dreams-grid">
      ${panel('Recent room reviews',table(['Room','Window end','Through event'],data.reviews.map(row=>[
        row.channel??row.room,when(row.windowEnd),row.throughSeq])))}
      ${panel('Observations',data.notes.length?`<ul class="dream-notes">${data.notes.map(row=>`<li>
        <div><strong>${esc(labels[row.kind]??row.kind)}${row.retiredAt?' · Retired':''}</strong>
        <span>${esc(row.channel??row.room)} · Event #${esc(row.anchorSeq)} · ${esc(when(row.windowEnd))}</span></div>
        <p>${esc(row.body)}</p></li>`).join('')}</ul>`:'<p class="empty">No observations recorded yet.</p>')}
    </div></div>`
}

function memoryTitle(file) {
  const heading=/^#\s+(.+)$/m.exec(file.text)
  return heading ? heading[1].trim() : file.name.replace(/\.md$/,'').replace(/-/g,' ')
}
const memoryBytes=text=>new TextEncoder().encode(text).length

function renderMemories(data) {
  memories=data
  const files=data?.files??[]
  if (!selectedMemory || !files.some(file=>file.name===selectedMemory)) selectedMemory=files[0]?.name
  const selected=files.find(file=>file.name===selectedMemory)
  const limit=data?.limits?.fileLimit??1200
  app.innerHTML=`<div class="dashboard"><div class="page-heading"><h1>Memories</h1>
    <button class="button primary" data-memory-action="new">New memory</button></div>
    <div class="memory-layout">
      <section class="panel" aria-labelledby="memory-list-title">
        <div class="panel-heading"><h2 id="memory-list-title">Memory files</h2><span class="count">${files.length} / ${data?.limits?.maxFiles??24}</span></div>
        ${files.length?`<nav class="memory-list" aria-label="Memory files">${files.map(file=>`<button class="memory-link" data-memory="${esc(file.name)}" aria-current="${file.name===selectedMemory}">
          <span class="memory-link-title">${esc(memoryTitle(file))}</span>
          <span class="memory-meta">${esc(file.name)} · ${esc(bytes(memoryBytes(file.text.trim())))}</span></button>`).join('')}</nav>`
        :'<p class="empty">No memory files yet.</p>'}
      </section>
      <div class="memory-editor">
        <section class="panel" aria-labelledby="memory-editor-title">
          <div class="panel-heading"><h2 id="memory-editor-title">${selected?esc(memoryTitle(selected)):'Edit memory'}</h2>
            ${selected?`<div class="buttons"><button class="button" data-memory-action="rename">Rename</button>
              <button class="button danger" data-memory-action="delete">Delete</button></div>`:''}
          </div>
          ${selected?`<div class="memory-editor-body">
            <p class="memory-file-meta"><code>${esc(selected.name)}</code><span id="memory-bytes"></span></p>
            <label class="visually-hidden" for="memory-text">Memory content</label>
            <textarea id="memory-text" class="memory-textarea" rows="18" spellcheck="false"></textarea>
            <div class="memory-actions"><span class="memory-limit">Max ${number.format(limit)} bytes per file. Saving updates the memory index.</span>
              <button class="button primary" id="save-memory" data-memory-action="save" disabled>Save memory</button></div>
          </div>`:'<p class="empty">Create a memory file to get started.</p>'}
        </section>
        <section class="panel" aria-labelledby="memory-index-title">
          <div class="panel-heading"><h2 id="memory-index-title">Memory index</h2>
            <span class="count">${esc(data?.revision?.slice(0,8)??'')}</span></div>
          <pre class="memory-index" id="memory-index">${esc(data?.index??'')}</pre>
        </section>
      </div>
    </div></div>`
  const textarea=byId('memory-text')
  if (textarea && selected) {
    textarea.value=selected.text
    updateMemoryCounter()
  }
}

function updateMemoryCounter() {
  const textarea=byId('memory-text')
  if (!textarea || !memories) return
  const limit=memories.limits?.fileLimit??1200
  const selected=memories.files.find(file=>file.name===selectedMemory)
  const trimmed=textarea.value.trim()
  const count=memoryBytes(trimmed)
  const label=byId('memory-bytes')
  if (label) {
    label.textContent=number.format(count)+' / '+number.format(limit)+' bytes'
    label.className=count>limit?'memory-bytes over':'memory-bytes'
  }
  const save=byId('save-memory')
  if (save) save.disabled=!trimmed || count>limit || (selected && textarea.value===selected.text)
}

function openMemoryDialog(mode) {
  const selected=memories?.files.find(file=>file.name===selectedMemory)
  if (mode!=='create' && !selected) return
  memoryDialog={mode, name:selected?.name}
  const create=mode==='create', rename=mode==='rename'
  byId('memory-dialog-title').textContent=create?'New memory':rename?'Rename memory':'Delete memory?'
  byId('memory-caption').textContent=create?'Create a file in the durable memory directory. The index updates automatically.':
    rename?`Rename ${selected.name}. The file content stays the same.`:
    `Delete ${selected.name}? This removes the file from the memory directory and the index.`
  byId('memory-name-label').hidden=byId('memory-name').hidden=!create&&!rename
  byId('memory-name').required=create||rename
  byId('memory-name').value=rename?selected.name:''
  byId('memory-body-label').hidden=byId('memory-body').hidden=!create
  byId('memory-body').required=create
  byId('memory-body').value=''
  byId('memory-error').hidden=true
  byId('submit-memory').textContent=create?'Create memory':rename?'Rename':'Delete memory'
  byId('submit-memory').className='button primary'+(create||rename?'':' danger')
  byId('memory-dialog').showModal()
  if (create||rename) { byId('memory-name').focus(); if (rename) byId('memory-name').select() }
  else byId('cancel-memory').focus()
}

async function saveMemory() {
  const textarea=byId('memory-text')
  if (!textarea || !selectedMemory) return
  if (sample) {showNotice('Sample memories only.');return}
  const button=byId('save-memory')
  button.disabled=true
  try {
    const data=await api('memories',{action:'update',name:selectedMemory,text:textarea.value})
    lastSectionData=JSON.stringify(data)
    renderMemories(data)
    showNotice(data.result)
  } catch (error) {showNotice(error.message);updateMemoryCounter()}
}

for (const id of ['cancel-memory','close-memory']) byId(id).addEventListener('click',()=>byId('memory-dialog').close())
byId('memory-form').addEventListener('submit',async event=>{
  event.preventDefault()
  if (!memoryDialog) return
  const mode=memoryDialog.mode
  const button=byId('submit-memory')
  button.disabled=true
  try {
    if (sample) {byId('memory-dialog').close();showNotice('Sample memories only.');return}
    const name=byId('memory-name').value.trim()
    const text=byId('memory-body').value
    let payload, next
    if (mode==='create') {payload={action:'create',name,text};next=name}
    else if (mode==='rename') {payload={action:'rename',name:memoryDialog.name,nextName:name};next=name}
    else {payload={action:'delete',name:memoryDialog.name};next=undefined}
    const data=await api('memories',payload)
    lastSectionData=JSON.stringify(data)
    selectedMemory=next
    byId('memory-dialog').close()
    renderMemories(data)
    showNotice(data.result)
  } catch (error) {
    const failure=byId('memory-error')
    failure.textContent=error.message
    failure.hidden=false
  } finally {button.disabled=false}
})

let lastSectionData
let sectionRequest
async function refresh() {
  if (refreshing || document.visibilityState==='hidden' || !section) return
  refreshing=true
  const request=sectionRequest
  const view=section
  try {
    if (view==='jobs') await refreshJobs()
    else if (view==='memories' && lastSectionData!==undefined) {
      // Keep unsaved editor text stable between explicit memory edits.
    } else {
      const data=sample?preview[view]:await api(view)
      if (request!==sectionRequest) return
      const serialized=JSON.stringify(data)
      if (lastSectionData!==serialized) {
        if (view==='memories') {
          lastSectionData=serialized
          renderMemories(data)
        } else {
          const focused=app.contains(document.activeElement)?document.activeElement.dataset.dream:undefined
          app.innerHTML=view==='overview'?overview(data):dreams(data)
          lastSectionData=serialized
          if (focused) app.querySelector('[data-dream]')?.focus({preventScroll:true})
        }
      }
    }
    if (request===sectionRequest) status(sample?'preview':'live',sample?'Sample data':'Connected')
  } catch (error) {
    if (request!==sectionRequest) return
    status('offline','Reconnecting')
    if (!lastSectionData && view!=='jobs') app.innerHTML=`<div class="state"><p role="status">${esc(error.message)}</p></div>`
    else if (view==='jobs' && !jobs.length) byId('workspace').innerHTML=`<div class="state"><p role="status">${esc(error.message)}</p></div>`
  } finally {
    refreshing=false
    if (request!==sectionRequest) void refresh()
  }
}

app.addEventListener('click',async event=>{
  const button=event.target.closest('[data-dream]')
  if (!button) return
  const action=button.dataset.dream
  if (sample) {showNotice('Sample schedule only.');return}
  button.disabled=true
  try {
    const result=await api('dreams',{action})
    showNotice(result.result)
    void refresh()
  } catch (error) {showNotice(error.message)}
  finally {button.disabled=false}
})

app.addEventListener('click',event=>{
  const link=event.target.closest('[data-memory]')
  if (link) {selectedMemory=link.dataset.memory;renderMemories(memories);return}
  const button=event.target.closest('[data-memory-action]')
  if (!button) return
  const action=button.dataset.memoryAction
  if (action==='new') openMemoryDialog('create')
  else if (action==='rename') openMemoryDialog('rename')
  else if (action==='delete') openMemoryDialog('delete')
  else if (action==='save') void saveMemory()
})
app.addEventListener('input',event=>{if (event.target.id==='memory-text') updateMemoryCounter()})

function navigate() {
  const hash=location.hash.slice(1)
  const view=['overview','jobs','dreams','memories'].includes(hash)?hash:'overview'
  if (section===view) return
  section=view
  sectionRequest={}
  lastSectionData=undefined
  for (const link of byId('sections').children) {
    if (link.dataset.view===view) link.setAttribute('aria-current','page')
    else link.removeAttribute('aria-current')
  }
  app.removeAttribute('aria-busy')
  if (section==='jobs') {
    shell()
    renderList()
    renderJob()
  } else app.innerHTML='<div class="state"><p>Loading…</p></div>'
  void refresh()
}

async function main() {
  if (!sample) {
    const config=await api('config')
    if (!config.live) {
      status('offline','Private dashboard')
      landing('Clungus Dashboard','Sign in to view live jobs, system health, inference routes, and dreams.',config.dashboard)
      return
    }
  }
  byId('sections').hidden=false
  addEventListener('hashchange',navigate)
  document.addEventListener('visibilitychange',()=>void refresh())
  navigate()
  if (!sample) setInterval(()=>void refresh(),4000)
}

main().catch(error=>{status('offline','Disconnected');landing('Couldn’t load dashboard',error.message)})
