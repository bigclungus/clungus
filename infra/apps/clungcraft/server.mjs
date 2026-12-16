import { createServer, request } from 'node:http'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { createVotes } from './votes.mjs'

// The app sandbox has no network interface to the game or gateway.
const assets = new Map([
  ['/', ['index.html', 'text/html']],
  ['/watch.css', ['watch.css', 'text/css']],
  ['/watch.js', ['watch.js', 'text/javascript']],
])
const feedPath = /^\/api\/watch\/(?:state|planner|live\/(?:index\.m3u8|\d{1,20}\.ts))$/
const csp = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; media-src 'self' blob:; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'"

const causes = new Set(['lava','fall','drowning','fire','burning','suffocation','void','starvation','freezing','explosion'])
async function deaths(file,res) {
  try {
    const {total,rows}=JSON.parse(await readFile(file,'utf8'))
    if (!Array.isArray(rows) || !Number.isSafeInteger(total) || total<rows.length) throw Error()
    const entries=rows.slice(0,50).map(({turn,at,cause})=>{
      if (!Number.isSafeInteger(turn) || turn<0 || !Number.isSafeInteger(at) || at<=0 || at>8640000000000000) throw Error()
      return {turn,at,cause:causes.has(cause)?cause:'unknown'}
    })
    res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({total,entries}))
  } catch(error) {
    if (error.code==='ENOENT') return res.writeHead(200,{'Content-Type':'application/json'}).end('{"total":0,"entries":[]}')
    res.writeHead(503).end()
  }
}

export async function createWatchServer(directory, socketPath) {
  const files = new Map()
  for (const [path,[filename,type]] of assets) {
    files.set(path, {body:await readFile(join(directory,filename)),type:type+'; charset=utf-8'})
  }
  const votes = createVotes(dirname(socketPath))
  const server = createServer((req,res) => {
    res.setHeader('X-Content-Type-Options','nosniff')
    res.setHeader('Referrer-Policy','no-referrer')
    res.setHeader('Content-Security-Policy',csp)
    res.setHeader('Cache-Control','no-store')
    if (req.url === '/api/watch/questions') return votes.handle(req,res,true)
    if (req.url === '/api/watch/votes') return votes.handle(req,res)
    if (req.method !== 'GET' && req.method !== 'HEAD') return res.writeHead(405,{Allow:'GET, HEAD'}).end()
    if (req.url === '/api/watch/deaths') return deaths(join(dirname(socketPath),'deaths','log.json'),res)
    if (req.url === '/healthz') return res.writeHead(204).end()
    const file = files.get(req.url.split('?',1)[0])
    if (file) {
      return res.writeHead(200,{'Content-Type':file.type,'Content-Length':file.body.length,
        'Cache-Control':file.type.startsWith('text/html') ? 'no-store, no-transform' : 'public, max-age=300'}).end(file.body)
    }
    if (!feedPath.test(req.url)) return res.writeHead(404).end()
    const fail = () => {
      if (res.destroyed || res.writableEnded) return
      if (res.headersSent) return res.destroy()
      res.writeHead(503,{'Retry-After':'2'}).end()
    }
    // Do not relay browser cookies, authorization or arbitrary upstream headers.
    const upstream = request({socketPath,path:req.url.slice('/api/watch'.length),method:req.method,
      signal:AbortSignal.timeout(6000)}, reply => {
      if (reply.statusCode !== 200) {
        reply.resume()
        return reply.statusCode === 404 ? res.writeHead(404).end() : fail()
      }
      for (const header of ['content-type','content-length','cache-control']) {
        if (reply.headers[header]) res.setHeader(header,reply.headers[header])
      }
      reply.on('error',fail).pipe(res)
    })
    upstream.on('error',fail)
    res.on('close',()=>upstream.destroy())
    upstream.end()
  })
  server.once('close',()=>votes.close())
  return server
}
