import type { ServerResponse } from 'node:http'
import type { CraftSnapshot } from '../../workflows/src/clungcraft.js'

export interface WatchConfig { url:string; channelIds:string[] }

const segment=/^\d{1,20}\.ts$/
const tag=/^#(?:EXTM3U|EXTINF:[\d.]+,|EXT-X-(?:(?:VERSION|TARGETDURATION|MEDIA-SEQUENCE|DISCONTINUITY-SEQUENCE):\d+|INDEPENDENT-SEGMENTS|DISCONTINUITY|ENDLIST|PROGRAM-DATE-TIME:[\dT:Z.+-]+))$/

// Only forward the small, relative, single-rendition playlists made by our
// encoder. In particular, no alternate hosts, key URLs or redirects.
function playlist(data:Buffer) {
  const lines=data.toString('utf8').trim().split(/\r?\n/)
  if (lines[0]!=='#EXTM3U' || !lines.some(line=>segment.test(line)) ||
      lines.some(line=>line && !segment.test(line) && !tag.test(line))) throw new Error('Invalid playlist')
  return data
}

function snapshot(data:Buffer) {
  const {version,runId,seq,at,status,goal,currentGoal,target,turn,inference,world,actions,recent}:CraftSnapshot=JSON.parse(data.toString('utf8'))
  if (version!==1 || typeof goal!=='string' || !Array.isArray(actions) || !Array.isArray(recent)) throw new Error('Invalid state')
  // Only the fields rendered by the HUD cross the gateway.
  const display=({turn,index,label,status}:CraftSnapshot['actions'][number])=>({turn,index,label,status})
  return Buffer.from(JSON.stringify({
    version,runId,seq,at,status,goal,currentGoal,turn,
    target:target && {item:target.item,count:target.count,have:target.have},
    inference:inference && {input:inference.input,output:inference.output,elapsedMs:inference.elapsedMs},
    world:world && {hp:world.hp,food:world.food,oxygen:world.oxygen,time:world.time},
    actions:actions.slice(0,8).map(display), recent:recent.slice(0,12).map(display),
  }))
}

async function read(url:URL,limit:number,signal:AbortSignal) {
  const response=await fetch(url,{redirect:'error',signal})
  if (!response.ok || !response.body || Number(response.headers.get('content-length'))>limit) {
    await response.body?.cancel()
    throw new Error('Unavailable')
  }
  let size=0
  const chunks:Uint8Array[]=[]
  for await (const chunk of response.body) {
    size+=chunk.byteLength
    if (size>limit) throw new Error('Oversize')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks,size)
}

export function watchFeed(config?:WatchConfig) {
  if (!config?.channelIds.length) return
  const url=new URL(config.url)
  if (url.protocol!=='http:' || !['127.0.0.1','[::1]'].includes(url.hostname) || !url.port ||
      url.pathname!=='/' || url.username || url.password || url.search || url.hash) {
    throw new Error('CLUNGCRAFT_WATCH_URL must be a loopback HTTP origin with a port')
  }
  const channels=new Set(config.channelIds)
  return {
    allows:(channelId:string)=>channels.has(channelId),
    async serve(path:string,res:ServerResponse) {
      const state=path==='/state'
      const manifest=path==='/live/index.m3u8'
      const media=path.startsWith('/live/') && segment.test(path.slice(6))
      if (!state && !manifest && !media) {res.writeHead(404).end();return}
      const disconnect=new AbortController()
      res.on('close',()=>disconnect.abort())
      try {
        const signal=AbortSignal.any([disconnect.signal,AbortSignal.timeout(4000)])
        const data=await read(new URL(path,url),media ? 8*1024*1024 : 64*1024,signal)
        const body=state ? snapshot(data) : manifest ? playlist(data) : data
        const mime=state ? 'application/json' : manifest ? 'application/vnd.apple.mpegurl' : 'video/mp2t'
        res.writeHead(200,{'content-type':mime,'content-length':body.length}).end(body)
      } catch {
        if (!res.destroyed) res.writeHead(503,{'retry-after':'2'}).end()
      }
    },
  }
}
