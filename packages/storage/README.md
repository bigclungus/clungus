# Conversation storage

Postgres holds the room transcript, the position consumed by the conversation workflow, the room's job directory and the dispatcher queue. A room is `discord:<channelId>`. Discord threads have their own channel IDs. The stored route also carries the guild and parent IDs for delivery checks.

## A conversation turn

1. `ingest` stores the inbound message and a wake in one transaction. Duplicate gateway events reuse the Discord message ID. A room row lock orders sequence assignment by commit, so concurrent arrivals cannot appear behind a cursor that already advanced.
2. `loadRoom` reads a consistent snapshot with the last committed cursor and up to eight newer inbound messages or terminal job results. Its structured memory contains a chronological tail through the event preceding the pending batch, earlier source-ranged summaries, explicit reply and starter anchors, recalled exchanges and live room state. The same assembly feeds `loadJobMemory`. Historical activity results retain the original `context` shape for replay.
3. `finishTurn` receives the highest processed event sequence. It advances the cursor and queues the reply in one transaction. Repeating that completion leaves the cursor and queue intact. Each send is at most 2,000 UTF-16 code units. An empty response still consumes the batch.
4. `jobState` records changes in the originating room. The first terminal state appends a room event and queues a wake. The conversation model receives the result in the same thread that requested the work.

## Discord reconnects

The gateway records the greatest Discord snowflake it has checked for each channel or thread. A live arrival leaves this checkpoint in place, so an offline gap can still be filled. Fresh enrollment starts at the first millisecond of the gateway session. When upgrading an existing archive, the parent and all its threads share an initial baseline just before the earliest human message captured anywhere under that admission. This includes older threads whose first recorded event points back to a missing message. A newly discovered thread inherits the same persistent baseline.

The gateway calls `discordRecoverySince` to obtain the earliest date for thread discovery and `discordRecoveryStart` for the exclusive channel cursor. `ingestDiscordRecovery` takes the channel, the greatest verified snowflake, the messages and an optional `contextOnly` flag. It commits the checkpoint and new originals together. Duplicate and overlapping pages preserve the existing event and advance the checkpoint monotonically. If a caller is holding messages for a later page, it must stop the checkpoint before their IDs.

Intermediate pages enter history as quiet context. On the final page the newest eight new human messages enter one conversation turn and generate a single wake. A replay of previously stored messages generates none. Recovery metadata carries the batch ID and context-only status. Each event retains the original timestamp, author, Discord message ID, reply reference and attachment references. Room sequence records intake order, which can differ from the order people spoke during an outage.

## Recall

Each source carries its room ID and sequence number. Automatic recall uses the incoming message, recent turns, the thread name, reply context and active job objectives. It combines full-text and embedding matches, then fetches neighboring original messages. A recent dream observation carries citations back to its source rows. Retiring the observation removes it from recall. Missing local encoder weights leave full-text retrieval available.

| Destination | Sources available to group recall |
| --- | --- |
| Admitted guild channel | Its own transcript and public threads under that channel |
| Public thread under an admitted parent | Its transcript, parent and public siblings |
| Private thread or thread of unknown type | Its own transcript and admitted parent. Its messages stay local by default. |
| Direct message | Its own transcript |

The optional third `Store` constructor argument maps names to arrays of Discord channel IDs for operator-verified shared audiences. Public threads may inherit a mapped parent's audience. A historical thread with unknown visibility needs an explicit mapping on its own ID to export history. Confirmed private threads and direct messages never export to another room. The guild and current admission list constrain every live cross-room read. New gateway events refresh older route records with verified Discord visibility and display name.

An archive grant associates a specific live room with a legacy source channel. A verified public child of an admitted parent inherits the parent's archive grants. Archive citations use `archive:<channelId>` and the original SQLite sequence. `searchHistory` defaults to the current room. Group scope adds authorized live rooms and archive grants. `readAround` uses the same authorization and fetches adjacent originals around an exact anchor. Stored Discord messages retain author and message IDs, timestamps, reply references and attachment URLs.

`readHistory` reads complete original rows, including an authorized source room passed as the fourth argument. Pass the returned `nextBefore` to walk backward. When one event exceeds the page budget, the result contains a `fragment` of its serialized JSON and a `nextOffset`. Pass both cursors back to read the following fragment. A null `nextBefore` reaches the beginning. Archive pagination follows source sequence, while archive neighborhoods follow source timestamps.

## Compaction

`nextCompaction` returns the oldest contiguous uncovered span in a backlogged room while keeping its latest 32 consumed sequence numbers outside compaction. Each batch has at most 32 source rows and a 24,000-byte target. A long event carries an excerpt marker, the original content length and its source address. `saveCompaction` takes the room, exact first and last sequence and summary text. It locks that room and accepts a write only when the range starts at the next uncovered sequence. A competing writer can win that comparison. The original transcript remains available through every summary range.

## Delivery

Initialize the operator control table before running dispatch. Separate dispatchers can call `claim("wake")` and `claim("send")`. A paused or stopped room keeps collecting inbound messages. Wake delivery can retry after lease loss. Outgoing Discord effects use a stable outbox ID and a two-minute lease. Every acknowledgement or failure checks the lease token.

An acknowledged send adds its actual text and Discord receipt to the room transcript. Sends from the same room go out in queue order. A definite rejection retries with backoff, up to eight attempts. An uncertain send or expired send lease parks the item and the remaining chunks of the same reply. Later turns and other rooms can proceed. The dispatcher can still record a late success for the original lease holder after expiry. Inspect `clungus_outbox` rows with `state = 'parked'` and their room, turn cursor, receipt and error to reconcile delivery.
