import { Pool } from 'pg'
import { initControl } from '../../operator/src/control.js'
import { Store } from '../../storage/src/index.js'
import { preflight } from './preflight.js'

export function ids(name: string): string[] {
  return (process.env[name] || '').split(',').map(value => value.trim()).filter(Boolean)
}

export const namespace = process.env.TEMPORAL_NAMESPACE || 'default'
export const address = process.env.TEMPORAL_ADDRESS || '127.0.0.1:7233'

export async function openServices(options: { preflight?: boolean } = {}) {
  const connectionString = process.env.DATABASE_URL
  if (!connectionString) throw new Error('Set DATABASE_URL before starting Clungus.')
  const control = new Pool({ connectionString, max: 4 })
  const store = new Store(connectionString, ids('CLUNGUS_DISCORD_CHANNEL_IDS'))
  try {
    await initControl(control)
    await store.init()
    // The gateway account only reaches Postgres; the worker owns identity files.
    if (options.preflight) await preflight({ db: control, shell: process.env.CLUNGUS_ENABLE_SHELL === 'true' })
  } catch (error) {
    await Promise.allSettled([control.end(), store.close()])
    throw error
  }
  return { store, control, close: () => Promise.all([control.end(), store.close()]) }
}
