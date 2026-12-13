import { setTimeout as sleep } from 'node:timers/promises'
import { Client, Connection } from '@temporalio/client'
import { Context } from '@temporalio/activity'
import { NativeConnection, Worker } from '@temporalio/worker'
import type { DiscordActionActivities } from '../../discord/src/actions.js'
import { downloadDiscordImage } from '../../discord/src/images.js'
import { startDiscord } from '../../discord/src/index.js'
import { assertAllowed } from '../../operator/src/control.js'
import { dispatchOne } from './dispatch.js'
import { address, ids, namespace, openServices } from './services.js'

async function main() {
  const token = process.env.DISCORD_TOKEN
  const channelIds = ids('CLUNGUS_DISCORD_CHANNEL_IDS')
  if (!token || !channelIds.length) throw new Error('Set DISCORD_TOKEN and CLUNGUS_DISCORD_CHANNEL_IDS.')
  const services = await openServices()
  let connection: Connection | undefined
  let actionConnection: NativeConnection | undefined
  let discord: Awaited<ReturnType<typeof startDiscord>> | undefined
  let stopping = false
  const stop = () => { stopping = true }
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
  try {
    connection = await Connection.connect({ address })
    const client = new Client({ connection, namespace })
    discord = await startDiscord({ token, channelIds, recovery: services.store,
      onMessage: message => services.store.ingest(message) })
    const { send, showTyping, updatePresence, performAction, findImage, createThread } = discord
    const actions: DiscordActionActivities = {
      async createDiscordThread({roomId, seq, name, jobId}) {
        if (!Number.isSafeInteger(seq) || seq < 1 || typeof name !== 'string' || !name.trim() || [...name.trim()].length > 100)
          throw new Error('Supply a starter message seq and a thread name of 1–100 characters.')
        const check = () => assertAllowed(services.control,roomId,jobId)
        await check()
        if (jobId !== undefined) {
          const job = await services.control.query('SELECT thread_room_id FROM clungus_jobs WHERE room_id=$1 AND job_id=$2',[roomId,jobId])
          if (!job.rowCount) throw new Error('Choose an existing job from this channel.')
          if (job.rows[0].thread_room_id) {
            const channelId = job.rows[0].thread_room_id.slice('discord:'.length)
            return {channelId,receipt:'Job already linked to <#'+channelId+'>.'}
          }
        }
        const room = await services.control.query('SELECT route FROM clungus_rooms WHERE room_id=$1',[roomId])
        const anchor = await services.store.resolveReplyTarget(roomId,{seq})
        if (!room.rows.length || !anchor) throw new Error('Unknown starter message in this channel.')
        const thread = await createThread(room.rows[0].route,anchor,name.trim(),check,
          AbortSignal.any([Context.current().cancellationSignal,AbortSignal.timeout(35_000)]))
        // Jobs owned by a thread already deliver progress and results to that room.
        if (roomId === 'discord:'+thread.channelId)
          return {channelId:thread.channelId,receipt:'Using this Discord thread <#'+thread.channelId+'> for progress.'}
        await services.store.registerJobThread(roomId,thread,jobId)
        return {channelId:thread.channelId,receipt:'Discord confirmed thread <#'+thread.channelId+'>.' + (jobId ? ' Job '+jobId+' linked.' : '')}
      },
      async performDiscordAction(action) {
        const room = await services.control.query('SELECT route FROM clungus_rooms WHERE room_id=$1', [action.roomId])
        if (!room.rows.length) throw new Error('Unknown Discord room.')
        const resolveMessage = async (seq: number) => (await services.store.resolveReplyTarget(action.roomId, {seq})) ?? undefined
        return performAction(room.rows[0].route, action, resolveMessage,
          () => assertAllowed(services.control, action.roomId, action.jobId),
          AbortSignal.any([Context.current().cancellationSignal, AbortSignal.timeout(40_000)]))
      },
      async openDiscordImage({ roomId, jobId, seq, name }) {
        await assertAllowed(services.control, roomId, jobId)
        const event = await services.control.query(`SELECT r.route, e.source_id FROM clungus_events e
          JOIN clungus_rooms r ON r.room_id=e.room_id
          WHERE e.room_id=$1 AND e.seq=$2 AND e.kind='inbound' AND r.room_id='discord:'||(r.route->>'channelId')`, [roomId, seq])
        const row = event.rows[0]
        if (!row) throw new Error('No Discord message matches that sequence in this room.')
        const signal = AbortSignal.any([Context.current().cancellationSignal, AbortSignal.timeout(38_000)])
        const upload = await findImage(row.route, row.source_id, name, signal)
        const key = [roomId, seq, upload.id]
        const cached = await services.control.query(
          'SELECT 1 FROM clungus_discord_images WHERE room_id=$1 AND seq=$2 AND attachment_id=$3', key)
        if (!cached.rowCount) {
          const data = await downloadDiscordImage(upload, signal)
          await services.control.query(`INSERT INTO clungus_discord_images(room_id,seq,attachment_id,mime_type,data)
            VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`, [...key, upload.mimeType, data])
        }
        return { content: `Image attached from message seq ${seq}: ${upload.name}`, image: { roomId, seq, attachmentId: upload.id } }
      },
    }
    actionConnection = await NativeConnection.connect({ address })
    const actionWorker = await Worker.create({ connection: actionConnection, namespace, taskQueue: 'clungus-discord', activities: actions })
    const check = (roomId: string) => assertAllowed(services.control, roomId)
    async function drain(kind: 'wake' | 'send') {
      while (!stopping) {
        try {
          if (!await dispatchOne(services.store, client, send, check, kind)) await sleep(350)
        } catch (error) {
          console.error('Outbox unavailable', kind, error)
          await sleep(2000)
        }
      }
    }
    async function indicateTyping() {
      // Discord expires typing after ten seconds. Observe the durable room cursor
      // so a gateway restart or an overlapping message needs no timer recovery.
      const lastPulse = new Map<string, number>()
      while (!stopping) {
        try {
          const routes = await services.store.typingRoutes()
          const active = new Set(routes.map(route => route.channelId))
          for (const id of lastPulse.keys()) if (!active.has(id)) lastPulse.delete(id)
          const now = Date.now()
          await Promise.all(routes.map(async route => {
            if (now - (lastPulse.get(route.channelId) ?? 0) < 7000) return
            lastPulse.set(route.channelId, now)
            try { await showTyping(route) }
            catch { console.warn('Discord typing indicator unavailable', route.channelId) }
          }))
        } catch (error) { console.error('Could not check pending chat replies', error) }
        await sleep(1000)
      }
    }
    async function publishActivity() {
      let lastError = ''
      while (!stopping) {
        // A running conversation workflow may be idle for days. Observe pending
        // replies and active jobs in Postgres, and count only live dream executions.
        const [work, dreams] = await Promise.allSettled([
          services.store.presenceActivity(),
          client.withDeadline(Date.now() + 2500, () => client.workflow.count(
            "WorkflowType = 'DreamWorkflow' AND ExecutionStatus = 'Running'",
          )),
        ])
        const missing = [
          ...(work.status === 'rejected' ? ['work'] : []),
          ...(dreams.status === 'rejected' ? ['dreams'] : []),
        ].join(', ')
        if (missing && missing !== lastError) console.warn('Discord presence data unavailable:', missing)
        lastError = missing
        if (!stopping) {
          try {
            updatePresence({
              chat: work.status === 'fulfilled' && work.value.chat,
              job: work.status === 'fulfilled' && work.value.job,
              dream: dreams.status === 'fulfilled' && dreams.value.count > 0,
            })
          } catch { console.warn('Discord presence update unavailable') }
        }
        // Sample and coalesce churn across rooms into at most one update per cycle.
        if (!stopping) await sleep(6000)
      }
    }
    console.log('Discord gateway ready')
    await Promise.all([actionWorker.run().finally(stop), drain('wake'), drain('wake'), drain('send'), drain('send'), indicateTyping(), publishActivity()])
  } finally {
    await actionConnection?.close()
    try { await discord?.close() } finally {
      try { await connection?.close() } finally { await services.close() }
    }
  }
}

main().catch(error => { console.error(error); process.exitCode = 1 })
