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
    discord = await startDiscord({ token, channelIds, onMessage: message => services.store.ingest(message) })
    const { send } = discord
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
    console.log('Discord gateway ready')
    await Promise.all([drain('wake'), drain('wake'), drain('send'), drain('send')])
  } finally {
    try { await discord?.close() } finally {
      try { await connection?.close() } finally { await services.close() }
    }
  }
}

main().catch(error => { console.error(error); process.exitCode = 1 })
