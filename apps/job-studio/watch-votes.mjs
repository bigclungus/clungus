const bubble='<svg aria-hidden="true" width="18" height="18" viewBox="0 0 18 18" fill="currentColor"><path fill-rule="evenodd" d="M1 2h16v11H8l-4 4v-4H1zm3 4v2h2V6zm4 0v2h2V6zm4 0v2h2V6z"/></svg>'
const panel=`
  <header>
    <h2 id="ideas-title">${bubble}Viewer ideas</h2>
    <span class="vote-clock" role="timer" aria-label="Time remaining">
      <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="8" cy="8" r="6.5"/><path d="M8 4v4l3 1.5"/></svg>
      <span>–:––</span>
    </span>
  </header>
  <p class="vote-rule">A clear winner with <strong>2+ votes</strong> sets Clungus’s next objective.</p>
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
  const jump=document.createElement('a')
  jump.href='#ideas'
  jump.className='button vote-jump'
  jump.innerHTML=bubble+'Vote'
  document.getElementById('connection').before(jump)
  watch.append(section)
  watch.classList.add('with-votes')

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
    section.classList.toggle('open',state.endsAt!==null)
    section.classList.toggle('ending',seconds<=15)
    if (state.previous && now()>=state.previous.expiresAt) previous.hidden=true
    if (!seconds) {prompt.textContent='Counting votes…';controls()}
  }
  function render(data) {
    state=data
    synced=performance.now()
    const {mine,suggestions,previous:winner}=data
    prompt.textContent=suggestions.length ? (mine?'Select another idea to switch votes.':'Select an idea to vote.') :
      'The first idea starts a one-minute vote.'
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
    previous.hidden=!winner
    if (winner) {
      find('footer p').textContent=winner.text
      find('footer span').textContent=winner.votes+' votes'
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
