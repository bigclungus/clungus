import type { RequestListener } from 'node:http'
import { cameraResources } from './clungcraft-watch.js'

const maxSegments = 8
const maxBytes = 8 * 1024 * 1024
const segmentSeconds = 15
const liveWindowMs = 150

export function createPublicFeed(origin:string):RequestListener {
  const lookup = cameraResources(origin)
  const pending = new Map<string,Promise<Buffer>>()
  // At most two small buffers. Many viewers can poll a half-second apart
  // without causing a new camera thread for every single browser request.
  const live = new Map<string,{body:Buffer; expires:number}>()
  const segments = new Map<string,{body:Buffer; expires:number}>()
  let bytes = 0

  // Encoder filenames are unique. Keep the newest small window in insertion
  // order so even frequent reads cannot extend an old segment's lifetime.
  function trim(incoming = 0) {
    const now = performance.now()
    for (const [path,entry] of segments) {
      if (entry.expires > now && segments.size + (incoming ? 1 : 0) <= maxSegments &&
          bytes + incoming <= maxBytes) break
      segments.delete(path)
      bytes -= entry.body.length
    }
  }

  return async (req,res)=>{
    res.setHeader('cache-control','no-store')
    res.setHeader('x-content-type-options','nosniff')
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405,{allow:'GET, HEAD'}).end()
      return
    }
    // Exact raw paths only, including when the request carries a query or
    // dot segments that URL parsing would otherwise normalize away.
    const path = req.url ?? ''
    const resource = lookup(path)
    if (!resource) { res.writeHead(404).end(); return }
    try {
      trim()
      const sample = live.get(path)
      let body = sample && sample.expires > performance.now() ? sample.body : segments.get(path)?.body
      if (!body) {
        let request = pending.get(path)
        if (!request) {
          // Bound distinct segment misses while still admitting both live
          // endpoints. A closed viewer must not abort another viewer's read.
          if (resource.media && pending.size >= 6) {
            res.writeHead(503,{'retry-after':'1'}).end()
            return
          }
          request = resource.load(AbortSignal.timeout(4000)).then(data=>{
            if (!resource.media) {
              live.set(path,{body:data,expires:performance.now() + liveWindowMs})
            } else if (data.length && data.length <= maxBytes) {
              trim(data.length)
              segments.set(path,{body:data,expires:performance.now() + segmentSeconds * 1000})
              bytes += data.length
            }
            return data
          }).finally(()=>pending.delete(path))
          pending.set(path,request)
        }
        body = await request
      }
      if (res.destroyed) return
      if (resource.media) res.setHeader('cache-control',`public, max-age=${segmentSeconds}, immutable`)
      res.writeHead(200,{'content-type':resource.mime,'content-length':body.length})
        .end(req.method === 'HEAD' ? undefined : body)
    } catch {
      if (!res.destroyed) res.writeHead(503,{'retry-after':'2'}).end()
    }
  }
}
