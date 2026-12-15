import { createHash, randomUUID } from 'node:crypto'
import { lstat, open, readFile, unlink } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { WorkflowNotFoundError, type Client } from '@temporalio/client'
import type { Pool } from 'pg'
import type { Route } from '../../core/src/types.js'
import { readLivePools } from '../../harness/src/backends.js'
import { assertAllowed, ControlHold } from '../../operator/src/control.js'
import { jobWorkflowId } from '../../workflows/src/protocol.js'
import { watchActivity, type WatchActivity } from './clungcraft-watch.js'
import { jobCardHistory } from './job-history.js'
import { dashboardAccess, type DashboardAccessConfig } from './dashboard-access.js'
import type { ManageMemories } from './memory-manage-workflow.js'
import type { MemoryManageRequest, MemoryManageResult } from './memory.js'

type Job = { id: string; room: string; route: Route; objective: string; status: string; detail: string; updatedAt: Date; stopping: boolean }
type DashboardOptions = { watch?: WatchActivity; db: Pool; temporal: Client; privateAccess?: { origin: string; owner: string; socket: string }; webAccess?: DashboardAccessConfig; memories?: (request: MemoryManageRequest) => Promise<MemoryManageResult> }

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
const snowflake = /^[1-9]\d{16,19}$/
const directory = new URL('./job-studio-web/', import.meta.url)
const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/studio.css', ['studio.css', 'text/css; charset=utf-8']],
  ['/studio.js', ['studio.js', 'text/javascript; charset=utf-8']],
])
const assetVersion = (content: Buffer) => createHash('sha256').update(content).digest('hex').slice(0, 12)
// Cloudflare caches the unversioned assets for hours past a deploy. Version the references in the
// no-cache HTML so a browser asks for fresh script and stylesheet URLs after each build.
const versionedIndex = new Map<string,Promise<string>>()
function dashboardIndex(name: 'studio' | 'watch' = 'studio') {
  const prior = versionedIndex.get(name)
  if (prior) return prior
  const index = Promise.all([
    readFile(new URL(name === 'studio' ? 'index.html' : 'watch.html', directory), 'utf8'),
    readFile(new URL(name + '.css', directory)),
    readFile(new URL(name + '.js', directory)),
  ]).then(([html, css, script]) => html
    .replace('./' + name + '.css', './' + name + '.css?v=' + assetVersion(css))
    .replace('./' + name + '.js', './' + name + '.js?v=' + assetVersion(script)))
    .catch(error => { versionedIndex.delete(name); throw error })
  versionedIndex.set(name, index)
  return index
}
const jobsSql = `SELECT j.job_id AS id,j.room_id AS room,r.route,j.objective,j.status,j.detail,
  j.updated_at AS "updatedAt",coalesce(c.stopping,false) AS stopping FROM clungus_jobs j
  JOIN clungus_rooms r ON r.room_id=coalesce(j.thread_room_id,j.room_id)
  LEFT JOIN clungus_job_cards c ON c.room_id=j.room_id AND c.job_id=j.job_id`
const active = (job: Pick<Job, 'status'>) => job.status === 'running' || job.status === 'waiting'

class DashboardError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}

function json(res: ServerResponse, status: number, value: unknown) {
  res.writeHead(status, {'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store'})
    .end(JSON.stringify(value))
}

async function body(req: IncomingMessage) {
  if (!req.headers['content-type']?.startsWith('application/json')) throw new DashboardError(415, 'Expected a JSON request.')
  const chunks: Buffer[] = []
  let length = 0
  for await (const chunk of req) {
    length += chunk.length
    if (length > 8192) throw new DashboardError(413, 'Request is too large.')
    chunks.push(chunk)
  }
  let value: unknown
  try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')) }
  catch { throw new DashboardError(400, 'Invalid request.') }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new DashboardError(400, 'Invalid request.')
  return value as Record<string, unknown>
}

async function services() {
  const snapshot = await open('/run/clungus-dashboard-health/services', 'r').catch(() => undefined)
  if (!snapshot) return []
  let content: string
  try {
    const stat = await snapshot.stat()
    if (Date.now() - stat.mtimeMs > 45_000) return []
    content = await snapshot.readFile('utf8')
  } finally { await snapshot.close() }
  return content.trim().split(/\r?\n\r?\n/).flatMap(block => {
    const info = new Map(block.split(/\r?\n/).map(line => line.split('=', 2) as [string, string]))
    const unit = info.get('Id')
    return unit?.startsWith('clungus-') && info.get('LoadState') !== 'not-found'
      ? [{unit, state: info.get('ActiveState'), detail: info.get('SubState')}] : []
  })
}

function inference() {
  try {
    const pools = readLivePools()
    return (['chat', 'job', 'vision', 'maintenance'] as const).map(role => ({
      role, routes: pools[role].map(({id, model, slots, effort, contextCatalog}) => ({
        id, model: model.id, slots, contextWindow: contextCatalog ? undefined : model.contextWindow,
        effort: role === 'chat' || role === 'job' ? effort?.[role] : undefined,
      })),
    }))
  } catch { return null }
}

function listen(server: Server, address: string | number) {
  return new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    const ready = () => { server.off('error', reject); resolve() }
    if (typeof address === 'number') server.listen(address, '127.0.0.1', ready)
    else server.listen(address, ready)
  })
}

export async function startDashboard({db, temporal, privateAccess, webAccess, memories, watch}: DashboardOptions, port = 18781) {
  if (privateAccess && (URL.parse(privateAccess.origin)?.origin !== privateAccess.origin ||
      !privateAccess.origin.startsWith('https://') || !privateAccess.owner.trim())) {
    throw new Error('Set the Clungus dashboard HTTPS origin and Tailscale owner login.')
  }
  const activity = watchActivity(watch)
  const web = webAccess && dashboardAccess(webAccess)
  const manageMemories = memories ?? (async (request: MemoryManageRequest) => {
    const handle = await temporal.workflow.start<typeof ManageMemories>('ManageMemories', {
      workflowId: 'memory-manage/' + randomUUID(), taskQueue: 'clungus-jobs',
      workflowExecutionTimeout: '45 seconds', args: [request],
    })
    return handle.result()
  })
  const schedule = temporal.schedule.getHandle('clungus-dreams')
  const liveTrace = new Map<string, {until: number; result: ReturnType<typeof jobCardHistory>}>()
  let serviceSnapshot: {until: number; result: ReturnType<typeof services>} | undefined

  async function request(req: IncomingMessage, res: ServerResponse, isTailscale: boolean) {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const path = isTailscale ? url.pathname.replace(/^\/dashboard(?=\/|$)/, '') : url.pathname
    const isWeb = !isTailscale && web && req.headers.host === web.host
    const live = isTailscale || Boolean(isWeb)
    res.setHeader('x-content-type-options', 'nosniff')
    res.setHeader('referrer-policy', 'no-referrer')
    res.setHeader('content-security-policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
    res.setHeader('x-frame-options', 'DENY')
    if (isTailscale && req.headers['tailscale-user-login'] !== privateAccess?.owner)
      throw new DashboardError(403, 'Connect to Tailscale with the dashboard owner account.')
    if (isWeb && !await web.allows(req.headers['cf-access-jwt-assertion']))
      throw new DashboardError(403, 'Sign in to the dashboard with Pocket ID.')
    if (req.method === 'GET' && path === '/healthz') { res.writeHead(204).end(); return }
    if (req.method === 'GET' && isTailscale && path === '') { res.writeHead(308, {location: '/dashboard/'}).end(); return }
    // An Activity has its own entry point and read-only sessions. Never use
    // Discord authorization to admit a viewer to either operator dashboard.
    if (!live && activity) {
      if (req.method === 'GET' && path === '/' && url.searchParams.has('frame_id') && url.searchParams.get('preview') !== '1') {
        const html = (await dashboardIndex('watch')).replace('DISCORD_APPLICATION_ID', activity.applicationId)
        res.removeHeader('x-frame-options')
        res.setHeader('content-security-policy', "default-src 'self'; media-src 'self' blob:; style-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'self' https://discord.com https://*.discord.com https://discordapp.com https://*.discordapp.com https://*.discordsays.com; form-action 'none'")
        res.writeHead(200, {'content-type':'text/html; charset=utf-8', 'cache-control':'no-store'}).end(html)
        return
      }
      if (req.method === 'GET' && (path === '/watch.css' || path === '/watch.js')) {
        const data = await readFile(new URL(path.slice(1), directory))
        const type = path === '/watch.js' ? 'text/javascript' : 'text/css'
        res.writeHead(200, {'content-type':type + '; charset=utf-8', 'cache-control':'no-cache'}).end(data)
        return
      }
      if (path.startsWith('/api/watch/')) {
        res.setHeader('cache-control','private, no-store')
        if (url.search) throw new DashboardError(400, 'Unexpected query.')
        if (req.method === 'POST' && path === '/api/watch/session') {
          if (req.headers.origin && req.headers.origin !== 'https://' + activity.applicationId + '.discordsays.com')
            throw new DashboardError(403, 'Open this Activity in Discord.')
          const session = await activity.signIn(await body(req))
          if (session === 'reauthorize') throw new DashboardError(401, 'Renew Discord authorization.')
          if (!session) throw new DashboardError(403, 'Open the Activity in an allowed Discord channel.')
          json(res, 200, session)
          return
        }
        if (req.method !== 'GET') throw new DashboardError(405, 'Read only.')
        await activity.serve(path.slice('/api/watch'.length), req.headers.authorization, res)
        return
      }
    }
    const asset = assets.get(path)
    if (req.method === 'GET' && asset) {
      if (asset[0] === 'index.html') {
        res.writeHead(200, {'content-type': asset[1]!, 'cache-control': 'no-cache'}).end(await dashboardIndex())
        return
      }
      const data = await readFile(new URL(asset[0]!, directory))
      res.writeHead(200, {'content-type': asset[1]!, 'cache-control': 'no-cache'}).end(data)
      return
    }
    if (req.method === 'GET' && path === '/api/config') {
      json(res, 200, {live, dashboard: web?.origin ?? (privateAccess && privateAccess.origin + '/dashboard/')})
      return
    }
    if (!live) throw new DashboardError(404, 'Live data is available on the private dashboard.')
    if (req.method === 'POST' && req.headers.origin !== (isWeb ? web.origin : privateAccess?.origin))
      throw new DashboardError(403, 'Send the request from the Clungus dashboard.')
    if (req.method === 'GET' && path === '/api/overview') {
      const now = Date.now()
      if (!serviceSnapshot || serviceSnapshot.until <= now) serviceSnapshot = {until: now + 10_000, result: services()}
      const [jobs, outbox, holds, units] = await Promise.all([
        db.query('SELECT status,count(*)::int AS count FROM clungus_jobs GROUP BY status'),
        db.query("SELECT state,count(*)::int AS count FROM clungus_outbox WHERE state IN ('pending','leased','parked') GROUP BY state"),
        db.query('SELECT scope,state,updated_at AS "updatedAt" FROM clungus_control ORDER BY updated_at DESC'),
        serviceSnapshot.result,
      ])
      json(res, 200, {jobs: jobs.rows, outbox: outbox.rows, holds: holds.rows, services: units, inference: inference()})
      return
    }
    if (req.method === 'GET' && path === '/api/jobs') {
      const {rows} = await db.query<Job>(jobsSql + " ORDER BY (j.status IN ('running','waiting')) DESC,j.updated_at DESC,j.job_id LIMIT 150")
      json(res, 200, {jobs: rows.map(({room, route, ...job}) => ({
        ...job, detail: job.detail.split('. Recent tools, oldest first:')[0], channel: route.displayName ?? route.channelId,
        discord: snowflake.test(route.channelId) ? 'https://discord.com/channels/' +
          (route.guildId && snowflake.test(route.guildId) ? route.guildId : '@me') + '/' + route.channelId : undefined,
        canControl: active(job) && !job.stopping,
      }))})
      return
    }
    if (req.method === 'GET' && path === '/api/dreams') {
      const [description, reviews, notes] = await Promise.all([
        temporal.withDeadline(Date.now() + 3000, () => schedule.describe()).catch(() => undefined),
        db.query(`SELECT d.room_id AS room,r.route->>'displayName' AS channel,d.window_end AS "windowEnd",d.through_seq AS "throughSeq"
          FROM clungus_dream_reviews d JOIN clungus_rooms r USING(room_id) ORDER BY d.window_end DESC LIMIT 25`),
        db.query(`SELECT d.room_id AS room,r.route->>'displayName' AS channel,d.window_end AS "windowEnd",d.kind,
          d.body,d.anchor_seq AS "anchorSeq",d.retired_at AS "retiredAt" FROM clungus_dreams d
          JOIN clungus_rooms r USING(room_id) ORDER BY d.window_end DESC LIMIT 40`),
      ])
      json(res, 200, {reviews: reviews.rows, notes: notes.rows, schedule: description && {
        paused: description.state.paused, next: description.info.nextActionTimes[0],
        last: description.info.recentActions.at(-1)?.takenAt, runs: description.info.numActionsTaken,
        running: description.info.runningActions.length,
      }})
      return
    }
    if (req.method === 'POST' && path === '/api/dreams') {
      const {action} = await body(req)
      if (action !== 'pause' && action !== 'resume') throw new DashboardError(400, 'Choose pause or resume.')
      await temporal.withDeadline(Date.now() + 5000, () => action === 'pause'
        ? schedule.pause('Paused from Clungus Dashboard') : schedule.unpause('Resumed from Clungus Dashboard'))
      json(res, 200, {result: action === 'pause' ? 'Dream schedule paused.' : 'Dream schedule resumed.'})
      return
    }
    if (req.method === 'GET' && path === '/api/memories') {
      const result = await manageMemories({action: 'list'})
      if (!result.ok) throw new DashboardError(400, result.error)
      const {ok, ...data} = result
      json(res, 200, data)
      return
    }
    if (req.method === 'POST' && path === '/api/memories') {
      const {action, name, nextName, text} = await body(req)
      let request: MemoryManageRequest
      if (action === 'create' || action === 'update')
        request = {action, name: typeof name === 'string' ? name : '', text: typeof text === 'string' ? text : ''}
      else if (action === 'rename')
        request = {action, name: typeof name === 'string' ? name : '', nextName: typeof nextName === 'string' ? nextName : ''}
      else if (action === 'delete')
        request = {action, name: typeof name === 'string' ? name : ''}
      else throw new DashboardError(400, 'Choose a memory action.')
      const result = await manageMemories(request)
      if (!result.ok) throw new DashboardError(400, result.error)
      const {ok, ...data} = result
      json(res, 200, data)
      return
    }
    if (!((req.method === 'GET' && path === '/api/trace') || (req.method === 'POST' && path === '/api/control')))
      throw new DashboardError(404, 'Page not found.')
    const jobId = url.searchParams.get('job')
    if (!jobId || jobId.length > 350) throw new DashboardError(400, 'Choose a job.')
    const job = (await db.query<Job>(jobsSql + ' WHERE j.job_id=$1', [jobId])).rows[0]
    if (!job) throw new DashboardError(404, 'This job is unavailable.')

    if (path === '/api/trace') {
      const run = url.searchParams.get('run') ?? undefined
      const beforeValue = url.searchParams.get('before')
      const before = beforeValue === null ? undefined : Number(beforeValue)
      if ((run !== undefined && !uuid.test(run)) || (before !== undefined && (!Number.isSafeInteger(before) || before < 1)))
        throw new DashboardError(400, 'Invalid trace page.')
      const load = () => jobCardHistory(temporal, db, job.id, run, before, 35, true)
      if (run || before) { json(res, 200, await load()); return }
      const now = Date.now()
      let current = liveTrace.get(job.id)
      if (!current || current.until < now) {
        if (liveTrace.size >= 64) liveTrace.delete(liveTrace.keys().next().value!)
        current = {until: now + 4000, result: load()}
        liveTrace.set(job.id, current)
      }
      json(res, 200, await current.result)
      return
    }

    const {action, text, requestId} = await body(req)
    if (typeof requestId !== 'string' || !uuid.test(requestId) || (action !== 'steer' && action !== 'stop'))
      throw new DashboardError(400, 'Choose a job action.')
    if (!active(job)) throw new DashboardError(409, 'This job has already closed.')
    const handle = temporal.workflow.getHandle(jobWorkflowId(job.id))
    try {
      if (action === 'stop') {
        await handle.cancel()
        await db.query('UPDATE clungus_job_cards SET stopping=true,next_check=now() WHERE room_id=$1 AND job_id=$2', [job.room, job.id])
        json(res, 200, {result: 'Stop requested. The job will confirm when it has stopped.'})
        return
      }
      if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > 4000)
        throw new DashboardError(400, 'Enter a direction of at most 4,000 UTF-8 bytes.')
      if (job.stopping) throw new DashboardError(409, 'This job is stopping.')
      await assertAllowed(db, job.room, job.id)
      if (job.room !== 'discord:' + job.route.channelId) await assertAllowed(db, 'discord:' + job.route.channelId)
      await handle.signal('steer', {id: 'dashboard/' + requestId, text: text.trim(), reportRejection: true})
      json(res, 200, {result: 'Guidance sent to this job.'})
    } catch (error) {
      if (error instanceof WorkflowNotFoundError) throw new DashboardError(409, 'This job has already closed.')
      if (error instanceof ControlHold) throw new DashboardError(409, error.message)
      throw error
    }
  }

  function server(isPrivate: boolean) {
    return createServer({requestTimeout: 20_000}, (req, res) => {
      void request(req, res, isPrivate).catch(error => {
        if (res.headersSent) { res.destroy(); return }
        if (error instanceof DashboardError) { json(res, error.status, {error: error.message}); return }
        console.warn('Clungus dashboard request unavailable', error instanceof Error ? error.name : 'unknown')
        json(res, 503, {error: 'The dashboard could not complete this request. Try again shortly.'})
      })
    })
  }
  const servers: Server[] = []
  const close = () => Promise.all(servers.map(http => new Promise<void>(resolve => http.close(() => resolve()))))
  try {
    const publicServer = server(false)
    await listen(publicServer, port)
    servers.push(publicServer)
    if (privateAccess) {
      const existing = await lstat(privateAccess.socket).catch(error => { if (error.code !== 'ENOENT') throw error })
      if (existing) {
        if (!existing.isSocket()) throw new Error('Unexpected file at the dashboard socket path.')
        await unlink(privateAccess.socket)
      }
      const privateServer = server(true)
      await listen(privateServer, privateAccess.socket)
      servers.push(privateServer)
    }
    return {close, address: publicServer.address()}
  } catch (error) {
    await close()
    throw error
  }
}
