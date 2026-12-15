import { createConnection } from 'node:net'
import type { CraftConsole } from '../../discord/src/clungcraft-console.js'

const socketPath = '/run/clungcraft-console/server.sock'
const unavailable = 'Minecraft console unavailable. Nothing was sent.'
const uncertain = 'Delivery uncertain. Check the game before issuing another command.'

// One connection and one write. A dropped response may follow an irreversible
// command, so never retry or treat a transport failure as a negative receipt.
export function sendConsoleCommand(command: string, path = socketPath): Promise<string> {
  if (!command.trim() || command.length > 4000 || /[\p{Cc}\u2028\u2029]/u.test(command))
    return Promise.resolve('Invalid console command. Nothing was sent.')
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

// Deliberately separate from the chat model, Temporal retries and the read-only Activity.
export function craftConsoleConfig(env: NodeJS.ProcessEnv, check: (room: string) => Promise<void>,
                                   send = sendConsoleCommand): CraftConsole | undefined {
  const guildId = env.CLUNGCRAFT_CONSOLE_GUILD
  const ownerId = env.CLUNGCRAFT_CONSOLE_OWNER
  const channels = env.CLUNGCRAFT_CONSOLE_CHANNEL_IDS
  if (!guildId && !ownerId && !channels) return
  const valid = (id: string) => /^[1-9]\d{14,19}$/.test(id)
  if (!guildId || !ownerId || !channels || ![guildId, ownerId, ...channels.split(',')].every(valid))
    throw Error('Invalid Minecraft console settings.')
  const channelIds = channels.split(',')
  return { guildId, ownerId, channelIds, async send(channelId, command) {
    const deadline = Date.now() + 5000
    if (!channelIds.includes(channelId)) return unavailable
    try { await check('discord:' + channelId) }
    catch { return 'Clungus controls are unavailable or paused. Nothing was sent.' }
    if (Date.now() > deadline) return unavailable
    return send(command)
  }}
}
