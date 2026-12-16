const button=document.getElementById('theme-toggle')
const system=matchMedia('(prefers-color-scheme: dark)')
const key='clungcraft.theme'
let preference
try {
  const saved=localStorage.getItem(key)
  if (saved==='light' || saved==='dark') preference=saved
} catch {} // Embedded viewers may disable storage.

function renderTheme() {
  const theme=preference ?? (system.matches?'dark':'light')
  document.documentElement.dataset.theme=theme
  button.title=theme==='dark'?'Switch to light mode':'Switch to dark mode'
  button.setAttribute('aria-label',button.title)
}

system.addEventListener('change',renderTheme)
button.addEventListener('click',()=>{
  preference=document.documentElement.dataset.theme==='dark'?'light':'dark'
  renderTheme()
  try {localStorage.setItem(key,preference)} catch {}
})
renderTheme()
button.hidden=false
