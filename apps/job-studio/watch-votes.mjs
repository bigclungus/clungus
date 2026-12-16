const panel=`
  <header>
    <h2 id="ideas-title">Next objective</h2>
    <span class="vote-clock" role="timer" aria-label="Time remaining"><span>1:00</span></span>
  </header>
  <p class="vote-rule">One suggestion needs one vote. With several, the leader needs two. Ties keep the current goal.</p>
  <form autocomplete="off">
    <textarea rows="2" maxlength="100" required aria-label="Suggest a Minecraft idea" placeholder="What should Clungus try?" enterkeyhint="send"></textarea>
    <div class="vote-submit"><span>0 / 100</span><button class="button" type="submit" disabled>Suggest &amp; vote</button></div>
  </form>
  <p class="vote-message" role="status"></p>
  <div class="vote-prompt"></div>
  <ul aria-label="Vote for one idea"></ul>
  <footer hidden>
    <div><strong role="status"></strong><span></span></div>
    <p dir="auto"></p>
    <p class="winner-focus" hidden></p>
  </footer>`

// The vote feed and the camera-aligned HUD arrive independently. A previous
// round's acknowledgment must never make a newer idea look accepted.
export function winnerProgress(winner,snapshot) {
  const receipt=snapshot?.viewer
  const labels={planning:'Planning',active:'In progress',retrying:'Replanning',complete:'Plan finished',expired:'Expired'}
  const matched=Number.isFinite(receipt?.endedAt) && receipt.endedAt===winner.endedAt
  const status=matched && Object.hasOwn(labels,receipt.status) ? receipt.status : 'queued'
  const objective=status==='active' && snapshot.objective?.trim()
  const focus=objective && objective.toLowerCase()!==winner.text.toLowerCase() ? 'Now · '+objective : ''
  return {status,label:labels[status] ?? 'Winner queued',focus}
}

function viewerId() {
  const key='clungcraft.viewer'
  try {
    const id=localStorage.getItem(key)
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) return id
  } catch {}
  // A random per-page ID still lets someone vote if storage is unavailable.
  const id=crypto.randomUUID()
  try {localStorage.setItem(key,id)} catch {}
  return id
}

export function mountVotes(watch) {
  const url=new URL('api/watch/votes',document.baseURI)
  const viewer=viewerId()
  const stream=watch.querySelector('.broadcast')
  const section=document.createElement('section')
  section.id='ideas'
  section.tabIndex=-1
  section.setAttribute('aria-labelledby','ideas-title')
  section.innerHTML=panel
  const find=selector=>section.querySelector(selector)
  const form=find('form'), input=find('textarea'), submit=find('button'), count=find('.vote-submit span')
  const prompt=find('.vote-prompt'), list=find('ul'), message=find('.vote-message')
  const previous=find('footer'), clock=find('.vote-clock span')
  watch.querySelector('#vote-panel').append(section)
  const timer=watch.querySelector('#vote-clock')
  mountPlanner(watch,viewer)
  let state, synced, pending, poll, ticker, away=false, failed=false, feedback=''
  let snapshot
  function updateWinner() {
    if (!state?.previous || previous.hidden) return
    const {status,label,focus}=winnerProgress(state.previous,snapshot)
    previous.dataset.status=status
    const badge=find('footer strong'), detail=find('.winner-focus')
    if (badge.textContent!==label) badge.textContent=label
    if (detail.textContent!==focus) detail.textContent=focus
    detail.hidden=!focus
  }
  const now=()=>state.now+performance.now()-synced
  const closed=()=>state?.endsAt!=null && now()>=state.endsAt
  const blocked=()=>!state || closed() || failed || pending?.posting
  function controls() {
    count.textContent=input.value.length+' / 100'
    submit.disabled=blocked() || !state.canSuggest || !input.value.trim()
    form.hidden=!!state && !state.canSuggest && !input.value
    message.textContent=failed?'Voting offline. Reconnecting…':feedback
    section.setAttribute('aria-busy',String(!!pending?.posting))
    for (const row of list.children) {
      const button=row.firstElementChild
      button.setAttribute('aria-disabled',String(!!blocked() || button.getAttribute('aria-pressed')==='true'))
    }
  }
  function tick() {
    if (!state) return
    const seconds=state.endsAt===null ? 60 : Math.max(0,Math.ceil((state.endsAt-now())/1000))
    clock.textContent=Math.floor(seconds/60)+':'+String(seconds%60).padStart(2,'0')
    timer.textContent=state.endsAt===null?'':clock.textContent
    section.classList.toggle('ending',seconds<=15)
    if (state.previous && now()>=state.previous.expiresAt) previous.hidden=true
    if (!seconds) {prompt.textContent='Counting votes…';controls()}
  }
  function render(data) {
    state=data
    synced=performance.now()
    const {mine,suggestions,previous:winner}=data
    prompt.textContent=data.endsAt!==null ? (mine?'Select another idea to switch votes.':'Select an idea to vote.') :
      'The first vote starts a one-minute round.'
    // Keep the buttons in place through refreshes so keyboard focus and
    // pointer targets stay on the same idea as the counts change.
    const remaining=new Map(suggestions.map(idea=>[idea.id,idea]))
    for (const row of [...list.children]) {
      if (!remaining.has(row.dataset.id)) row.remove()
      else remaining.delete(row.dataset.id)
    }
    for (const id of remaining.keys()) {
      const row=document.createElement('li')
      row.dataset.id=id
      row.innerHTML=`<button type="button" aria-pressed="false">
        <span class="vote-count"><svg aria-hidden="true" width="14" height="9" viewBox="0 0 14 9" fill="none" stroke="currentColor" stroke-width="2"><path d="m1 8 6-6 6 6"/></svg><b></b></span>
        <span class="vote-text" dir="auto"></span>
        <svg class="vote-check" aria-label="Your vote" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2"><path d="m2 8 4 4 8-8"/></svg>
      </button>`
      row.firstElementChild.addEventListener('click',()=>{
        if (!blocked() && state.mine!==id) void request({round:state.round,id})
      })
      list.append(row)
    }
    for (const row of list.children) {
      const idea=suggestions.find(item=>item.id===row.dataset.id)
      row.firstElementChild.setAttribute('aria-pressed',String(idea.id===mine))
      row.querySelector('.vote-text').textContent=idea.text
      row.querySelector('b').textContent=idea.votes
    }
    const nothing=list.querySelector('[data-id=nothing]')
    if (nothing && list.lastElementChild!==nothing) list.append(nothing)
    previous.hidden=!winner
    if (winner) {
      find('footer p').textContent=winner.text
      find('footer span').textContent=winner.votes+(winner.votes===1?' vote':' votes')
      updateWinner()
    }
    tick()
  }

  async function request(body) {
    if (pending?.posting || (!body && pending)) return
    // A vote supersedes a slow poll. Never retry a submission automatically.
    clearTimeout(poll)
    pending?.abort()
    const controller=new AbortController()
    const timeout=setTimeout(()=>controller.abort(),6000)
    const current=pending={posting:!!body,abort:()=>controller.abort()}
    const headers={'X-Viewer-Id':viewer}
    if (body) {
      feedback=''
      headers['Content-Type']='application/json'
      controls()
    }
    try {
      const response=await fetch(url,{headers,method:body?'POST':'GET',body:JSON.stringify(body),
        credentials:'omit',redirect:'error',cache:'no-store',signal:controller.signal})
      const data=await response.json()
      if (pending!==current) return
      if (!response.ok || data.error) {
        if (body && typeof data.error==='string') {feedback=data.error;return}
        throw new Error()
      }
      failed=false
      if (body?.text && body.text===input.value.trim()) input.value=''
      render(data)
    } catch {
      if (pending!==current) return
      failed=true
      if (body) feedback='Couldn’t confirm your vote. Check the list before trying again.'
    } finally {
      clearTimeout(timeout)
      if (pending===current) {
        pending=undefined
        controls()
        const interval=state?.endsAt==null ? 6500 : Math.min(3000,Math.max(800,state.endsAt-now()+150))
        if (ticker) poll=setTimeout(()=>void request(),failed?6000:body && feedback?500:interval)
      }
    }
  }
  input.addEventListener('input',()=>{feedback='';controls()})
  input.addEventListener('keydown',event=>{
    if (event.key==='Enter' && !event.isComposing) {event.preventDefault();form.requestSubmit()}
  })
  form.addEventListener('submit',event=>{
    event.preventDefault()
    if (blocked() || !state.canSuggest || !input.value.trim()) return
    void request({round:state.round,text:input.value.trim()})
  })

  function layout() {
    if (away || document.hidden || document.fullscreenElement || stream.classList.contains('game-only')) {
      clearTimeout(poll)
      clearInterval(ticker)
      ticker=undefined
      if (!pending?.posting) {pending?.abort();pending=undefined}
    } else if (!ticker) {
      ticker=setInterval(tick,500)
      tick()
      void request()
    }
  }
  document.addEventListener('visibilitychange',layout)
  document.addEventListener('fullscreenchange',layout)
  window.addEventListener('resize',layout)
  window.addEventListener('pagehide',()=>{away=true;layout()})
  window.addEventListener('pageshow',()=>{away=false;layout()})
  window.addEventListener('online',()=>{if (ticker) void request()})
  layout()
  return next=>{snapshot=next;updateWinner()}
}

function mountPlanner(watch,viewer) {
  const ask=watch.querySelector('#ask-panel'), planner=watch.querySelector('#planner-panel')
  ask.innerHTML=`
    <h2>Ask the planner</h2>
    <p class="vote-rule">Questions and answers are public. One question per minute across all viewers. Use Vote to change the goal.</p>
    <form autocomplete="off">
      <textarea aria-label="Question for the planner" placeholder="Why are you heading underground?" maxlength="100" rows="2" required></textarea>
      <div class="vote-submit"><span>0 / 100</span><button type="submit" class="button" disabled>Ask Qwen</button></div>
    </form>
    <p class="vote-message" role="status"></p>
    <div class="entries"></div>`
  planner.innerHTML=`
    <h2>Planner traces</h2>
    <p class="vote-rule">Qwen’s thoughts from recent planning turns. These can include guesses and discarded ideas.</p>
    <div class="entries"></div>`
  const form=ask.querySelector('form'), input=form.querySelector('textarea'), button=form.querySelector('button')
  const message=ask.querySelector('.vote-message')
  let posting=false, queued, loading=false
  const el=(tag,text)=>{const node=document.createElement(tag);node.textContent=text;return node}
  function render(panel,rows,empty) {
    const list=panel.querySelector('.entries')
    const key=rows.map(r=>r.at).join(',')
    if (list.dataset.key===key) return
    list.dataset.key=key
    const prior=new Map([...list.children].map(node=>[node.dataset.at,node]))
    const next=rows.map((r,index)=>{
      if (prior.has(String(r.at))) return prior.get(String(r.at))
      const time=new Date(r.at).toLocaleTimeString([],{hour:'numeric',minute:'2-digit'})
      const item=document.createElement(r.thought?'details':'article')
      item.dataset.at=r.at
      if (r.thought) {
        item.open=index===0
        item.append(el('summary','Turn '+r.turn+' · '+time+' · '+(r.elapsedMs/1000).toFixed(1)+' s'))
        const steps=el('ol','')
        for (const step of r.plan) steps.append(el('li',step))
        item.append(el('h3',r.plan.length?'Selected plan':'No valid plan'),steps,el('h3','Thinking'),el('p',r.thought))
      } else {
        item.append(el('small','Turn '+r.turn+' · '+time),el('h3',r.question),el('p',r.answer))
      }
      return item
    })
    list.replaceChildren(...(next.length?next:[el('p',empty)]))
  }
  const options={credentials:'omit',cache:'no-store',redirect:'error'}
  async function refresh() {
    if (loading || document.hidden || (ask.hidden && planner.hidden && !queued)) return
    loading=true
    try {
      const response=await fetch(new URL('api/watch/planner',document.baseURI),{...options,signal:AbortSignal.timeout(6000)})
      if (!response.ok) throw Error()
      const rows=await response.json()
      render(ask,rows.filter(r=>r.answer),'No recent answers yet.')
      render(planner,rows.filter(r=>r.thought),'Waiting for Qwen’s next full plan…')
      if (queued) {
        const answered=rows.some(r=>r.askedAt===queued.askedAt)
        if (answered || Date.now()>queued.expiresAt || rows.some(r=>r.askedAt>queued.askedAt)) {
          message.textContent=answered?'Answered below.':'No reply received. Please try again.'
          queued=undefined
        }
      }
    } catch {
      for (const list of watch.querySelectorAll('.entries:empty')) list.textContent='Waiting for the planner feed…'
    } finally { loading=false }
  }
  function update() {
    button.disabled=posting || !input.value.trim()
    form.querySelector('span').textContent=input.value.length+' / 100'
  }
  input.addEventListener('input',update)
  input.addEventListener('keydown',event=>{
    if (event.key==='Enter' && !event.isComposing) {event.preventDefault();form.requestSubmit()}
  })
  form.addEventListener('submit',async event=>{
    event.preventDefault()
    if (posting || !input.value.trim()) return
    posting=true
    update()
    const text=input.value.trim()
    message.textContent='Sending…'
    try {
      const response=await fetch(new URL('api/watch/questions',document.baseURI),{
        ...options,method:'POST',headers:{'Content-Type':'application/json','X-Viewer-Id':viewer},
        body:JSON.stringify({text}),signal:AbortSignal.timeout(6000),
      })
      const data=await response.json()
      if (!response.ok) {message.textContent=data.error || 'Could not ask the planner.';return}
      queued=data
      message.textContent='Waiting for a safe turn to answer “'+data.text+'”'
      if (text===input.value.trim()) input.value=''
      void refresh()
    } catch { message.textContent='Couldn’t confirm delivery. Check the answers before retrying.' }
    finally { posting=false; update() }
  })
  const observer=new MutationObserver(refresh)
  for (const panel of [ask,planner]) observer.observe(panel,{attributes:true,attributeFilter:['hidden']})
  document.addEventListener('visibilitychange',refresh)
  setInterval(refresh,4000)
}
