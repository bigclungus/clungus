// Local development only. Use the individual systemd services on the guest.
import { spawn } from 'node:child_process'
import { access, mkdir } from 'node:fs/promises'
import { createServer, createConnection } from 'node:net'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'

const root=fileURLToPath(new URL('../',import.meta.url))
const craft=resolve(root,'dist/packages/runtime/src/clungcraft.js')
const bot=resolve(process.env.CLUNGCRAFT_DIR || resolve(homedir(),'dev/clungcraft'))
const state=resolve(process.env.CLUNGCRAFT_LIVE_DIR || resolve(bot,'.clungcraft-agent/live'))
const address='127.0.0.1'
const gamePort=25483, temporalPort=17233, hudPort=18765, watchPort=8766
const env={...process.env, CLUNGCRAFT_DIR:bot, CLUNGCRAFT_BOT:'localpov',
  TEMPORAL_ADDRESS:address+':'+temporalPort, TEMPORAL_NAMESPACE:'default',
  CLUNGCRAFT_SOCKET:resolve(state,'mc.sock')}
delete env.RELAYPOOL_API_KEY
const [command,...args]=process.argv.slice(2)

function available(port) {
  return new Promise((ok,fail)=>{
    const socket=createServer()
    socket.on('error',()=>fail(new Error('Port '+port+' in use. Stop the previous service before starting another.')))
    socket.listen(port,address,()=>socket.close(ok))
  })
}

async function up() {
  await Promise.all([gamePort,temporalPort,hudPort,watchPort].map(available))
  await access(resolve(bot,'camera/watch.py'))
  await mkdir(state,{recursive:true,mode:0o700})
  const children=[]
  const done=Promise.withResolvers()
  let stopping=false
  function launch(binary,argv,worker=false) {
    const settings={...env}
    if (worker && env.CLUNGCRAFT_RELAY_POOL) settings.RELAYPOOL_API_KEY=process.env.RELAYPOOL_API_KEY
    // Let the supervisor finish saving its world even if pnpm closes the tty.
    const child=spawn(binary,argv,{cwd:root,env:settings,stdio:'inherit',detached:binary==='python3'})
    child.on('error',error=>done.resolve(error))
    child.on('exit',(code,signal)=>{
      if (!stopping) done.resolve(new Error(binary+' exited ('+(signal || code)+')'))
    })
    children.push(child)
  }
  for (const sig of ['SIGINT','SIGTERM','SIGHUP']) process.on(sig,()=>done.resolve())
  try {
    launch('temporal',['server','start-dev','--ip',address,'--port',String(temporalPort),'--headless',
      '--db-filename',resolve(state,'temporal.db'),'--log-level','error'])
    launch('python3',['-B',resolve(bot,'camera/watch.py'),'--state',state,'--port',String(gamePort),
      '--parent-pid',String(process.pid),
      '--http',String(watchPort),'--overlay',String(hudPort),'--difficulty',process.env.CLUNGCRAFT_DIFFICULTY||'normal',
      ...(process.env.CLUNGCRAFT_SEED ? ['--seed',process.env.CLUNGCRAFT_SEED] : [])])
    async function waitFor(port) {
      for (let i=0;i<320 && !stopping;i++) {
        // The camera HTTP server starts before world generation finishes.
        const ready=port===watchPort
          ? await fetch('http://'+address+':'+port+'/health',{signal:AbortSignal.timeout(2000)})
              .then(res=>res.json()).then(health=>health.ready===true).catch(()=>false)
          : await new Promise(ok=>{
              const s=createConnection(port,address)
              s.once('error',()=>ok(false))
              s.once('connect',()=>{s.destroy();ok(true)})
            })
        if (ready) return
        await sleep(500)
        if (stopping) return
      }
      throw new Error('Startup timed out on port '+port)
    }
    const result=await Promise.race([done.promise.then(error=>({error})),
      Promise.all([waitFor(temporalPort),waitFor(watchPort)]).then(()=>({ready:true}))])
    if (!result.ready) { if (result.error) throw result.error; return }
    launch(process.execPath,[craft,'worker','--host',address,'--port',String(gamePort),'--username','Clungus',
      '--context',process.env.CLUNGCRAFT_CONTEXT||'1024'],true)
    launch(process.execPath,[craft,'overlay','--port',String(hudPort)])
    console.log('Watch http://127.0.0.1:8766/ · use pnpm craft:live start --goal "..." in another terminal.')
    if (args.length) {
      const start=spawn(process.execPath,[craft,'start',...args],{cwd:root,env,stdio:'inherit'})
      children.push(start)
      start.once('error',error=>done.resolve(error))
      start.once('exit',code=>{
        if (code) console.warn('Mission was not started. Use pnpm craft:live status to check for an existing mission.')
      })
    }
    const error=await done.promise
    if (error) throw error
  } finally {
    stopping=true
    for (const child of children.reverse()) {
      if (child.exitCode===null && child.signalCode===null) child.kill('SIGTERM')
    }
  }
}

async function main() {
  if (!command || command==='--help') {
    console.log('pnpm craft:live up [--goal TEXT] [--until ITEM=COUNT|dawn] [--turns N]\n'+
      'pnpm craft:live start --goal TEXT [--until ITEM=COUNT|dawn] [--turns N]\n'+
      'pnpm craft:live steer --goal TEXT\n' +
      'pnpm craft:live status | pause | resume | stop')
    return
  }
  await access(craft).catch(()=>{throw new Error('Run pnpm build first')})
  if (command==='up') return up()
  if (!['start','steer','status','pause','resume','stop'].includes(command)) throw new Error('See pnpm craft:live --help')
  const child=spawn(process.execPath,[craft,command,...args],{cwd:root,env,stdio:'inherit'})
  child.once('exit',code=>{process.exitCode=code??1})
}
main().catch(error=>{console.error(error.message);process.exitCode=1})
