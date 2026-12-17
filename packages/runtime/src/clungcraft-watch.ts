import { randomBytes } from 'node:crypto'
import type { ServerResponse } from 'node:http'
import { craftAgenda } from './clungcraft-agenda.js'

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

const splitIds = ['wood','stone_pickaxe','iron_ingot','iron_pickaxe','diamond','diamond_pickaxe',
  'nether','blaze_rod','ender_pearl','ender_eye','end','dragon'] as const

function publicSpeedrun(value:unknown, at:unknown) {
  if (!value || typeof value !== 'object' || typeof at !== 'string') return
  const {startedAt,fromDeath,splits} = value as {startedAt?:unknown;fromDeath?:unknown;splits?:unknown}
  const now = Date.parse(at)
  if (typeof startedAt !== 'number' || !Number.isSafeInteger(startedAt) || startedAt <= 0 ||
      !Number.isFinite(now) || startedAt > now || !splits || typeof splits !== 'object' || Array.isArray(splits)) return
  const safe = Object.fromEntries(splitIds.flatMap(id => {
    const time = (splits as Record<string,unknown>)[id]
    return typeof time === 'number' && Number.isSafeInteger(time) && time >= startedAt && time <= now
      ? [[id,time]] : []
  }))
  return {startedAt,fromDeath:fromDeath===true,splits:safe}
}

function snapshot(data:Buffer,includeRunId:boolean) {
  const state=JSON.parse(data.toString('utf8'))
  const {actions,recent,target,inference,world,viewer}=state
  if (state.version!==1 || typeof state.goal!=='string' || !Array.isArray(actions) || !Array.isArray(recent))
    throw new Error('Invalid state')
  // Project only the scalar fields displayed by the HUD. No checkpoint, raw
  // command, error details, position or nested object is forwarded wholesale.
  function fields(source:Record<string,unknown>, ...keys:string[]) {
    const out:Record<string,string|number>={}
    for (const key of keys) {
      const value=source[key]
      if (typeof value==='string' || typeof value==='number') out[key]=value
    }
    return out
  }
  const display=(action:Record<string,unknown>)=>fields(action,'turn','index','label','status')
  const item=(value:unknown)=>typeof value==='string' && /^[a-z][a-z0-9_]{0,63}$/.test(value)
  const inventory=world?.inventory && typeof world.inventory==='object' && !Array.isArray(world.inventory)
    ? Object.fromEntries(Object.entries(world.inventory).filter(([id,n])=>
      item(id) && typeof n==='number' && Number.isSafeInteger(n) && n>0 && n<=65536).slice(0,64))
    : undefined
  // Java player slots only. Never relay custom names, lore, components or NBT.
  const gear=world?.loadout
  const seen=new Set<number>()
  const bounded=(v:number,max:number)=>Number.isSafeInteger(v) && v>=0 && v<=max
  const loadout=Array.isArray(gear?.slots) ? {
    selected:bounded(gear.selected,8)?gear.selected:undefined,
    level:bounded(gear.level,2147483647)?gear.level:undefined,
    progress:Number.isFinite(gear.progress) && gear.progress>=0 && gear.progress<=1 ? gear.progress:undefined,
    slots:gear.slots.slice(0,46).flatMap((row:typeof gear.slots[number])=>{
      if (!row) return []
      const {slot,name,count,max,durability}=row
      if (!bounded(slot,45) || seen.has(slot) || !item(name) || !bounded(count,99) || !count) return []
      seen.add(slot)
      return [{slot,name,count,...(max && bounded(max,65535) && bounded(durability,max) && {durability,max})}]
    }),
  } : undefined
  return Buffer.from(JSON.stringify({
    ...fields(state,'version','seq','at','status','goal','currentGoal','turn'),
    ...(includeRunId && fields(state,'runId')),
    ...craftAgenda(state),
    speedrun:publicSpeedrun(state.speedrun,state.at),
    target:typeof target?.item==='string' ? fields(target,'item','count','have') : undefined,
    inference:inference && fields(inference,'input','output','elapsedMs'),
    world:world && {...fields(world,'hp','food','oxygen','time'),inventory,loadout,
      held:item(world.held) ? world.held : undefined},
    viewer:Number.isSafeInteger(viewer?.endedAt) && ['planning','active','retrying','complete','expired'].includes(viewer.status)
      ? {...fields(viewer,'endedAt','status'),label:typeof viewer.label==='string' ? viewer.label.slice(0,100) : undefined} : undefined,
    actions:actions.slice(0,8).map(display), recent:recent.slice(0,12).map(display),
  }))
}

async function read(url:URL,limit:number,signal:AbortSignal) {
  const response=await fetch(url,{redirect:'error',signal})
  if (response.status!==200 || !response.body || Number(response.headers.get('content-length'))>limit) {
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
  if (!size) throw new Error('Empty response')
  return Buffer.concat(chunks,size)
}

// Resolve only the encoder's relative media files and projected HUD. Never
// interpret a viewer-provided request target as an arbitrary URL.
export function cameraResources(origin:string,includeRunId=false) {
  const url=new URL(origin)
  if (url.protocol!=='http:' || !['127.0.0.1','[::1]'].includes(url.hostname) || !url.port ||
      url.pathname!=='/' || url.username || url.password || url.search || url.hash) {
    throw new Error('CLUNGCRAFT_WATCH_URL must be a loopback HTTP origin with a port')
  }
  return (path:string)=>{
    const state=path==='/state'
    const manifest=path==='/live/index.m3u8'
    const media=path.startsWith('/live/') && segment.test(path.slice(6))
    if (!state && !manifest && !media) return
    const mime=state ? 'application/json' : manifest ? 'application/vnd.apple.mpegurl' : 'video/mp2t'
    return {media,mime,async load(signal:AbortSignal) {
      const data=await read(new URL(path,url),media ? 8*1024*1024 : 64*1024,signal)
      return state ? snapshot(data,includeRunId) : manifest ? playlist(data) : data
    }}
  }
}

export function watchFeed(config?:WatchConfig) {
  if (!config?.channelIds.length) return
  const lookup=cameraResources(config.url,true)
  const channels=new Set(config.channelIds)
  return {
    allows:(channelId:string)=>channels.has(channelId),
    async serve(path:string,res:ServerResponse) {
      const resource=lookup(path)
      if (!resource) {res.writeHead(404).end();return}
      const disconnect=new AbortController()
      res.on('close',()=>disconnect.abort())
      try {
        const signal=AbortSignal.any([disconnect.signal,AbortSignal.timeout(4000)])
        const body=await resource.load(signal)
        res.writeHead(200,{'content-type':resource.mime,'content-length':body.length}).end(body)
      } catch {
        if (!res.destroyed) res.writeHead(503,{'retry-after':'2'}).end()
      }
    },
  }
}

export interface WatchActivity extends WatchConfig {
  applicationId: string
  secret: string
  access: (channelId:string, guildId:string, userId:string) => Promise<boolean>
}

type Viewer = {channelId:string; guildId:string; userId:string; checked:number; until:number; checking?:Promise<boolean>}
const id=/^[1-9]\d{16,19}$/

// A used authorization code or expired bearer needs a new Discord grant.
// Rate limits and outages must reach the gateway's 503 handler, with no
// Discord response body returned to the viewer.
async function oauth(path:string, options:RequestInit) {
  const response=await fetch('https://discord.com/api/v10/'+path,{
    ...options,redirect:'error',signal:AbortSignal.timeout(6000),
  })
  if (response.ok) return await response.json() as Record<string,unknown>
  await response.body?.cancel()
  if (response.status===401 || (path==='oauth2/token' && response.status===400)) return
  throw new Error('Discord authorization unavailable')
}

export function watchActivity(config?:WatchActivity) {
  if (!config?.secret || !id.test(config.applicationId)) return
  const feed=watchFeed(config)
  if (!feed) return
  const {applicationId,secret,access}=config
  const sessions=new Map<string,Viewer>()

  const allowed=async (viewer:Viewer)=>{
    try {return await access(viewer.channelId,viewer.guildId,viewer.userId)}
    catch (error) {
      const status=(error as {status?:number}).status
      if (status===403 || status===404) return false
      throw error
    }
  }
  return {
    applicationId,
    async signIn({channelId,guildId,code}: Record<string,unknown>) {
      if (typeof code!=='string' || !/^[\w.-]{1,512}$/.test(code) ||
          typeof channelId!=='string' || !id.test(channelId) || !feed.allows(channelId) ||
          typeof guildId!=='string' || !id.test(guildId)) return
      const token=await oauth('oauth2/token',{
        method:'POST',body:new URLSearchParams({client_id:applicationId,client_secret:secret,grant_type:'authorization_code',code}),
      })
      if (token===undefined) return 'reauthorize' as const
      const {access_token:accessToken,expires_in:expires}=token
      if (typeof accessToken!=='string' || !accessToken || typeof expires!=='number' || !Number.isFinite(expires) || expires<1)
        throw new Error('Invalid Discord token response')
      const until=Date.now()+Math.min(3600,expires)*1000
      const me=await oauth('users/@me',{headers:{authorization:'Bearer '+accessToken}})
      if (me===undefined) return 'reauthorize' as const
      const userId=me.id
      if (typeof userId!=='string' || !id.test(userId)) throw new Error('Invalid Discord user response')
      const now=Date.now()
      const viewer={channelId,guildId,userId,checked:now,until}
      if (!await allowed(viewer)) return
      if (until<=Date.now()) return 'reauthorize' as const
      for (const [key,value] of sessions) if (value.until<=now) sessions.delete(key)
      const session=randomBytes(32).toString('base64url')
      sessions.set(session,viewer)
      return {accessToken,session}
    },
    async serve(path:string,authorization:string|undefined,res:ServerResponse) {
      const key=authorization?.match(/^Bearer ([\w-]{43})$/)?.[1]
      const viewer=key && sessions.get(key)
      const now=Date.now()
      if (!viewer || viewer.until<=now) {
        if (key) sessions.delete(key)
        res.writeHead(401).end()
        return
      }
      if (now-viewer.checked>=15000) {
        // A playlist refresh, segment and HUD poll can all arrive together.
        // Await the same permission check and keep access closed on errors.
        viewer.checking??=allowed(viewer).finally(()=>{delete viewer.checking})
        if (!await viewer.checking) {
          sessions.delete(key)
          res.writeHead(403).end()
          return
        }
        if (viewer.until<=Date.now()) {
          sessions.delete(key)
          res.writeHead(401).end()
          return
        }
        viewer.checked=now
      }
      await feed.serve(path,res)
    },
  }
}
