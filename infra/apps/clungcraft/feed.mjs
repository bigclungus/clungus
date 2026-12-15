import { createServer } from 'node:http'
import { createPublicFeed } from '../../../packages/runtime/src/public-clungcraft-feed.ts'

// The user socket unit owns the endpoint across restarts. No new TCP port.
if (process.env.LISTEN_PID !== String(process.pid) || process.env.LISTEN_FDS !== '1')
  throw Error('Start with the clungcraft-public.socket unit')
createServer(createPublicFeed('http://127.0.0.1:8766')).listen({fd:3})
