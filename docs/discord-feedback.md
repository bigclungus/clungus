# Discord message feedback

In a monitored channel or thread of the configured private guild, right-click or long-press the original message, select **Apps → Clungus feedback**, then choose a rating. Only the reviewer sees the panel, confirmations and rewrite editor. Reopen the same message to change a rating or undo it. A favorite is a voice rating. Participation and rewrite choices are saved independently.

Deploy the gateway with `CLUNGUS_FEEDBACK_GUILD_ID` set to the intended guild. Registration adds one guild-scoped MESSAGE command and preserves other commands and their permissions. The gateway checks guild scope, channel admission, View Channel, Read Message History and Use Application Commands. Each follow-up checks the original target and reviewer. Discord forwards, webhooks, system posts and unrelated bots are ineligible. For older bot accounts, an exact archive match to a previously attributed Clungus message is required.

## PostgreSQL contract

`clungus_feedback` contains one row per `(guild_id, channel_id, message_id, reviewer_id, field)`. All four Discord IDs are text. The fields are independent.

| field | values |
| --- | --- |
| `voice` | `favorite` (Banger / Use this), `good`, `bad`, `out_of_character` |
| `participation` | `quiet` on either author kind, `reply` on a human message |
| `rewrite` | The reviewer's preferred reply to a Clungus message, up to 2,000 characters |

A NULL `value` is an undone rating. `interaction_id` is the numeric Discord snowflake of the latest change to that dimension. Older or duplicate deliveries leave the latest choice intact. `author_kind` is `human` or `clungus`. `turn_cursor` is a nullable Clungus room sequence. `served_model` is the model identifier reported by the inference endpoint when available. A versioned alias identifies what the endpoint reported; it does not attest a model file digest. Historical rows can have both references NULL.

For a sent message, join `clungus_outbox` on `room_id = 'discord:' || channel_id`, `kind = 'send'` and `receipt = message_id`. Each Discord part of a multipart reply has its own outbox row. For a human target, join `clungus_events` by room, `kind='inbound'` and `source_id=message_id`; join `clungus_turn_sources` by `(room_id,seq)` for the exact consuming turn when known. This also works for turns that chose silence.

For confirmed bot-generated chat output, additionally require `f.author_kind='clungus'`, `o.state='done'` and `o.model_source IS NOT NULL`. The JSON reference holds `runId` and `activityId` of the originating chat `modelStep`. In Temporal, use workflow ID `room:` followed by the outbox room ID and that run ID. Match the scheduled activity by its activity ID, then the completion by scheduled event ID. Its result's `text` is the original output for a plain reply. If the reference includes `toolCallId`, match `calls[].id` and use that call's `args.text` (a targeted reply or an in-turn update). This identifies the original generation even when Discord split the delivery. Original activities are subject to Temporal retention. The outbox's `text` contains the pre-delivery **part** and is not a byte-for-byte substitute for the original generation.

These positive source references are recorded for model-authored replies to batches containing only human inbound events. Job results, mixed human/job batches, job progress posts, synthetic notices and missing historical provenance do not qualify. A model-authored reply to a human question about a job is still ordinary chat. Do not infer authorship or adapter version from a nickname, the selected route, the current adapter, or message timestamps. Feedback contains no copy of the selected message or prompt. The reviewer-supplied rewrite is the only free-text feedback field.

## Read-only count on the VM

From an operator shell, the following reads an aggregate count in a read-only transaction using the installed Node runtime and the VM's existing database connection. It does not print environment values or message content.

```sh
cd /opt/clungus/current
sudo bin/node --env-file=/etc/clungus/worker.env --env-file=/etc/clungus/local.env --input-type=module <<'JS'
import pg from 'pg'
const db = new pg.Client({connectionString: process.env.DATABASE_URL})
await db.connect()
try {
  await db.query('BEGIN READ ONLY')
  const result = await db.query(`
    SELECT f.value, count(*) AS reviews, count(DISTINCT f.message_id) AS messages
    FROM clungus_feedback f
    JOIN clungus_outbox o ON o.room_id='discord:' || f.channel_id
      AND o.kind='send' AND o.state='done' AND o.receipt=f.message_id
    WHERE f.author_kind='clungus' AND f.field='voice'
      AND f.value IS NOT NULL AND o.model_source IS NOT NULL
    GROUP BY f.value ORDER BY f.value`)
  console.table(result.rows)
  await db.query('COMMIT')
} finally {
  await db.end()
}
JS
```
