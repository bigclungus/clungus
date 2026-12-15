import { createConnection } from 'node:net'
import { Context } from '@temporalio/activity'
import type { Pool } from 'pg'
import { assertAllowed } from '../../operator/src/control.js'
import type { MinecraftActivities } from '../../workflows/src/activities.js'
import { conversationWorkflowId, jobWorkflowId } from '../../workflows/src/protocol.js'
import { craftChatAvailable } from './clungcraft-chat.js'

const socketPath = '/run/clungcraft-console/server.sock'
const unavailable = 'Minecraft console unavailable. Nothing was sent.'
const uncertain = 'Delivery uncertain. Check the game before issuing another command.'

// One connection and one write. A dropped response may follow an irreversible
// command, so never retry or treat a transport failure as a negative receipt.
export function sendConsoleCommand(command: string, path = socketPath, active = () => true): Promise<string> {
  if (!command.trim() || command.length > 4000 || /[\p{Cc}\u2028\u2029]/u.test(command))
    return Promise.resolve('Invalid console command. Nothing was sent.')
  command = command.trimStart().replace(/^\/\s*/, '')
  if (!command) return Promise.resolve('Invalid console command. Nothing was sent.')
  return new Promise(resolve => {
    const socket = createConnection({path})
    let attempted = false
    let reply = ''
    const timer = setTimeout(failed, 6000)
    function finish(result: string) {
      clearTimeout(timer)
      socket.destroy()
      resolve(result)
    }
    function failed() { finish(attempted ? uncertain : unavailable) }
    socket.once('error', failed)
    socket.once('close', failed)
    socket.once('connect', () => {
      if (!active()) return finish(unavailable)
      attempted = true
      socket.write(JSON.stringify({command}) + '\n')
    })
    socket.setEncoding('utf8')
    socket.on('data', chunk => {
      reply += chunk
      if (reply.length > 65536) return failed()
      if (!reply.includes('\n')) return
      try {
        const receipt = JSON.parse(reply)
        if (receipt.sent === false) return finish('Minecraft console declined the request. Nothing was sent.')
        if (receipt.sent !== true || typeof receipt.output !== 'string') return failed()
        finish(receipt.output.trim() || 'Sent to Minecraft. No console output received.')
      } catch { failed() }
    })
  })
}

// Only the gateway has access to server stdin. Recheck the recorded room
// and any operator holds at dispatch, independently of the model's arguments.
export function minecraftCommandActivity(control: Pool, path = socketPath,
    current = () => Context.current()): MinecraftActivities['runMinecraftCommand'] {
  return async ({roomId, jobId, args}) => {
    const {info, cancellationSignal} = current()
    const expected = jobId === undefined ? conversationWorkflowId(roomId) : jobWorkflowId(jobId)
    const active = () => !cancellationSignal.aborted && Date.now() - info.scheduledTimestampMs < 8000
    if (process.env.CLUNGCRAFT_CONSOLE_ENABLED !== 'true' || info.attempt !== 1 ||
        info.workflowExecution?.workflowId !== expected || !active()) return unavailable
    if (typeof args?.command !== 'string' || Object.keys(args).length !== 1)
      return 'Supply one Minecraft command. Nothing was sent.'
    try {
      if (!await craftChatAvailable(control, roomId)) return unavailable
      await assertAllowed(control, roomId, jobId)
    } catch { return 'Clungus controls are unavailable or paused. Nothing was sent.' }
    return sendConsoleCommand(args.command, path, active)
  }
}
