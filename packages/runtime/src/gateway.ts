import { setTimeout as sleep } from 'node:timers/promises'
import { Client, Connection } from '@temporalio/client'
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
    const { send, showTyping, updatePresence } = discord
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
    await Promise.all([drain('wake'), drain('wake'), drain('send'), drain('send'), indicateTyping(), publishActivity()])
  } finally {
    try { await discord?.close() } finally {
      try { await connection?.close() } finally { await services.close() }
    }
  }
}

main().catch(error => { console.error(error); process.exitCode = 1 })
