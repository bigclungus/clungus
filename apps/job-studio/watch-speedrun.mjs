const milestones = [
  ['wood','Wood supplies'],
  ['stone_pickaxe','Stone pickaxe'],
  ['iron_ingot','Iron ingot'],
  ['iron_pickaxe','Iron pickaxe'],
  ['diamond','First diamond'],
  ['diamond_pickaxe','Diamond pickaxe'],
  ['nether','Enter the Nether'],
  ['blaze_rod','Blaze rod'],
  ['ender_pearl','Ender pearl'],
  ['ender_eye','Eye of ender'],
  ['end','Enter the End'],
  ['dragon','Defeat the dragon'],
]

export const speedrunMarkup = `
  <details class="agenda speedrun" open hidden>
    <summary><strong>Beat the game</strong><span class="run-count"></span><time class="run-clock" aria-label="Elapsed run time"></time></summary>
    <p class="run-origin" hidden>Tracking started mid-run.</p>
    <ol aria-label="Milestones this life">${milestones.map(([id,label])=>
      `<li data-milestone="${id}"><span>${label}</span><small aria-label="Pending">—</small></li>`).join('')}</ol>
  </details>`

export function formatSplit(start, end) {
  const seconds = Math.max(0,Math.floor((end-start)/1000))
  return [Math.floor(seconds/3600),Math.floor(seconds/60)%60,seconds%60]
    .map(part=>String(part).padStart(2,'0')).join(':')
}

export function tickSpeedrun(root, now=Date.now()) {
  if (root.hidden) return
  const {startedAt,finishedAt} = root.dataset
  root.querySelector('.run-clock').textContent=formatSplit(Number(startedAt),finishedAt ? Number(finishedAt) : now)
}

export function renderSpeedrun(root, run) {
  root.hidden=!run
  if (!run) return
  root.dataset.startedAt=run.startedAt
  root.dataset.finishedAt=run.splits.dragon ?? ''
  root.querySelector('.run-origin').hidden=run.fromDeath===true
  root.querySelector('.run-count').textContent=milestones.filter(([id])=>Number.isFinite(run.splits[id])).length+' / '+milestones.length
  for (const row of root.querySelectorAll('[data-milestone]')) {
    const split=run.splits[row.dataset.milestone]
    const complete=Number.isFinite(split)
    row.dataset.state=complete?'done':'pending'
    const time=row.querySelector('small')
    time.textContent=complete ? formatSplit(run.startedAt,split) : '—'
    time.setAttribute('aria-label',complete?'Completed at '+time.textContent:'Pending')
  }
  tickSpeedrun(root)
}
