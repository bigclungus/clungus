# Conversation storage

Postgres holds the room transcript, the position consumed by the conversation workflow, the room's job directory and the dispatcher queue. A room is `discord:<channelId>`. Discord threads have their own channel IDs. The stored route also carries the guild and parent IDs for delivery checks.

## A conversation turn

1. `ingest` stores the inbound message and a wake in one transaction. Duplicate gateway events reuse the Discord message ID. A room row lock orders sequence assignment by commit, so concurrent arrivals cannot appear behind a cursor that already advanced.
2. `loadRoom` reads a consistent snapshot with the last committed cursor and up to eight newer inbound messages or terminal job results. The model gets known jobs, recent messages and unconfirmed outgoing replies as context. For a Discord thread started from an archived message, both workers can see the exact starter when its parent channel is on the configured allowlist.
3. `finishTurn` receives the highest processed event sequence. It advances the cursor and queues the reply in one transaction. Repeating that completion leaves the cursor and queue intact. Each send is at most 2,000 UTF-16 code units. An empty response still consumes the batch.
4. `jobState` records changes in the originating room. The first terminal state appends a room event and queues a wake. The conversation model receives the result in the same thread that requested the work.

## Recall

The initial prompt uses excerpts. `searchHistory` returns full-text matches from the room with sequence numbers. `readHistory` returns original events in chronological order within each page. Pass the returned `nextBefore` to walk backward. When one event exceeds the page budget, the result contains a `fragment` of its serialized JSON and a `nextOffset`. Pass both cursors back to read the following fragment. A page with a null `nextBefore` reaches the beginning. The archive retains author and message IDs, timestamps, reply references and attachment URLs from intake. Binary attachments and Discord messages that predate intake require separate sources.

## Delivery

Initialize the operator control table before running dispatch. Separate dispatchers can call `claim("wake")` and `claim("send")`. A paused or stopped room keeps collecting inbound messages. Wake delivery can retry after lease loss. Outgoing Discord effects use a stable outbox ID and a two-minute lease. Every acknowledgement or failure checks the lease token.

An acknowledged send adds its actual text and Discord receipt to the room transcript. Sends from the same room go out in queue order. A definite rejection retries with backoff, up to eight attempts. An uncertain send or expired send lease parks the item and the remaining chunks of the same reply. Later turns and other rooms can proceed. The dispatcher can still record a late success for the original lease holder after expiry. Inspect `clungus_outbox` rows with `state = 'parked'` and their room, turn cursor, receipt and error to reconcile delivery.
