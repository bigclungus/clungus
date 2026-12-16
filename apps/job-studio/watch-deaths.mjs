export function sinceLastDeath(at,now=Date.now()) {
  if (!Number.isSafeInteger(at) || at<=0) return ''
  const seconds=Math.max(0,Math.floor((now-at)/1000))
  const days=Math.floor(seconds/86400)
  const hours=Math.floor(seconds/3600)%24
  const minutes=Math.floor(seconds/60)%60
  const parts=[days && days+'d', (days || hours) && hours+'h', (days || hours || minutes) && minutes+'m', seconds%60+'s']
  return parts.filter(Boolean).join(' ')+' since last death'
}
