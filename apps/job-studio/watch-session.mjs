// One in-memory spectator session per Activity. HTTP 401 on a media request
// retires that session. A permanent denial must stop all retries and playback.
export function watchSession({host,authorize,open,waiting,denied}) {
  const lifetime=new AbortController()
  let player,attempt,timer,away=false,backoff=1000,lastExpiry

  function cancel() {
    clearTimeout(timer)
    attempt?.abort()
    attempt=undefined
  }
  function close() {
    lifetime.abort()
    cancel()
    player?.()
    player=undefined
  }
  function reject() {
    close()
    denied()
  }
  function retry() {
    if (away || lifetime.signal.aborted) return
    waiting()
    timer=setTimeout(connect,backoff)
    backoff=Math.min(30000,Math.max(1000,backoff*2))
  }
  function expired(code) {
    if (!player) return
    const stop=player
    player=undefined
    stop()
    if (code!==401) return reject()
    // Immediately refresh the first expired session. If the gateway keeps
    // losing new sessions, throttle renewals without permanently giving up.
    const now=Date.now()
    if (lastExpiry===undefined || now-lastExpiry>30000) backoff=0
    lastExpiry=now
    retry()
  }
  async function connect() {
    if (away || attempt || player || lifetime.signal.aborted) return
    clearTimeout(timer)
    const current=attempt=new AbortController()
    // SDK calls do not take an AbortSignal. Ignore a late result after a
    // timeout or pagehide so it can never replace the current player.
    timer=setTimeout(()=>{cancel();retry()},20000)
    try {
      const session=await authorize(current.signal)
      if (current.signal.aborted) return
      clearTimeout(timer)
      attempt=undefined
      if (!session) return reject()
      const stop=open(session,code=>{
        if (player===stop) expired(code)
      })
      player=stop
    } catch {
      if (current.signal.aborted) return
      cancel()
      retry()
    }
  }
  const listen=(event,handler)=>host.addEventListener(event,handler,{signal:lifetime.signal})
  listen('online',connect)
  listen('pagehide',()=>{away=true;cancel()})
  listen('pageshow',()=>{away=false;void connect()})
  void connect()
  return close
}
