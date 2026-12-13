import type { Pool } from 'pg'
import type { FeedbackChange, FeedbackField, FeedbackState, FeedbackStore, FeedbackTarget } from '../../core/src/feedback.js'

export function feedbackStore(pool:Pool): FeedbackStore {
  return {
    async historicalSelf(channel,message) {
      const r=await pool.query('SELECT 1 FROM clungus_archive_sources WHERE channel_id=$1 AND message_id=$2 AND historical_self LIMIT 1',[channel,message])
      return !!r.rowCount
    },
    async review(target:FeedbackTarget,change?:FeedbackChange):Promise<FeedbackState> {
      const key=[target.guild,target.channel,target.message,target.reviewer]
      if (change) {
        const {field,value,interaction}=change
        const valid=field==='participation'
          ? value===null || value==='quiet' || (target.author==='human' && value==='reply')
          : target.author==='clungus' && (value===null || (field==='rewrite'
            ? value.trim().length>0 && value.length<=2000 : ['favorite','good','bad','out_of_character'].includes(value)))
        if (!valid) throw new Error('Invalid feedback for this message.')
        // Keep one latest interaction per dimension, including after undo. A delayed
        // duplicate can neither recreate a removed rating nor overwrite a newer one.
        await pool.query(`INSERT INTO clungus_feedback AS f
          (guild_id,channel_id,message_id,reviewer_id,field,value,interaction_id,author_kind,turn_cursor,served_model)
          SELECT $1,$2,$3,$4,$5,$6,$7,$8,coalesce(o.turn_cursor,t.turn_cursor),o.served_model
          FROM (SELECT 1) seed LEFT JOIN LATERAL (
            SELECT coalesce(turn_cursor,source_cursor) AS turn_cursor,served_model FROM clungus_outbox WHERE room_id='discord:'||$2
              AND kind='send' AND receipt=$3 AND $8='clungus' ORDER BY id LIMIT 1
          ) o ON true LEFT JOIN LATERAL (
            SELECT s.turn_cursor FROM clungus_events e JOIN clungus_turn_sources s USING(room_id,seq)
            WHERE e.room_id='discord:'||$2 AND e.kind='inbound' AND e.source_id=$3 AND $8='human'
          ) t ON true
          ON CONFLICT (guild_id,channel_id,message_id,reviewer_id,field) DO UPDATE SET
          value=excluded.value,interaction_id=excluded.interaction_id,
          turn_cursor=coalesce(f.turn_cursor,excluded.turn_cursor),served_model=coalesce(f.served_model,excluded.served_model)
          WHERE f.interaction_id<excluded.interaction_id`,[...key,field,value,interaction,target.author])
      }
      const r=await pool.query<{field:FeedbackField;value:string}>(`SELECT field,value FROM clungus_feedback
        WHERE guild_id=$1 AND channel_id=$2 AND message_id=$3 AND reviewer_id=$4 AND value IS NOT NULL`,key)
      return Object.fromEntries(r.rows.map(row=>[row.field,row.value]))
    },
  }
}
