import type { Pool } from 'pg'
import { Context } from '@temporalio/activity'
import { assertAllowed } from '../../operator/src/control.js'
import type { DiscordActionActivities } from '../../discord/src/actions.js'
import type { startDiscord } from '../../discord/src/index.js'
import { downloadDiscordImage, readDiscordText } from '../../discord/src/attachments.js'

export function attachmentActivity(db: Pool, find: Awaited<ReturnType<typeof startDiscord>>['findAttachment']): DiscordActionActivities['openDiscordImage'] {
  return async ({roomId,jobId,seq,name,offset}) => {
    await assertAllowed(db,roomId,jobId)
    const event = await db.query(`SELECT r.route, e.source_id FROM clungus_events e
      JOIN clungus_rooms r ON r.room_id=e.room_id
      WHERE e.room_id=$1 AND e.seq=$2 AND e.kind='inbound' AND r.room_id='discord:'||(r.route->>'channelId')`,[roomId,seq])
    const row = event.rows[0]
    if (!row) throw new Error('No Discord message matches that sequence in this room.')
    const signal = AbortSignal.any([Context.current().cancellationSignal,AbortSignal.timeout(38_000)])
    const upload = await find(row.route,row.source_id,name,signal)
    if (upload.kind === 'text') return {content:await readDiscordText(upload,seq,offset ?? 0,signal)}
    if (offset) throw new Error('Images open in one step. Omit the text page offset.')
    const key = [roomId,seq,upload.id]
    const cached = await db.query('SELECT 1 FROM clungus_discord_images WHERE room_id=$1 AND seq=$2 AND attachment_id=$3',key)
    if (!cached.rowCount) {
      const data = await downloadDiscordImage(upload,signal)
      await db.query(`INSERT INTO clungus_discord_images(room_id,seq,attachment_id,mime_type,data)
        VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,[...key,upload.mimeType,data])
    }
    return {content:`Image attached from message seq ${seq}: ${upload.name}`,image:{roomId,seq,attachmentId:upload.id}}
  }
}
