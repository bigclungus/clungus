# Discord conversations and background jobs

Each Discord channel or thread has its own long-lived `ConversationWorkflow({roomId})` on `clungus-chat`. Start or wake it with Temporal's signal-with-start after storing a Discord event. The workflow drains pending pages on startup, after each committed turn and whenever it receives `wake()`. A wake carries no message data. The room ID comes from the adapter, and remains fixed for reads, job routing and outbound replies.

The model sees the room's original pending messages, source IDs, authors, reply metadata, recent conversation and known jobs. History tools can retrieve older messages in the same room. Any message in the room can refer to a job. The model chooses whether to reply, start work or forward guidance using the objective and conversational context.

For a 32k model window, chat and jobs target roughly 12k tokens of chronological verbatim room history, 4k of earlier summaries with inclusive source ranges, 3k of reply targets and related exchanges, and 2k of room state. An unused share can extend the verbatim window. The remaining space holds instructions, persona, pending messages, tools and generation. Subsequent tool rounds make room for the latest tool results and recalculate the visible ranges. Narrower backend windows can repack the same source records at model admission. Token counts depend on the backend tokenizer.

The displayed memory carries original room IDs and event sequences. Its `missing` pairs identify inclusive gaps in that room after accounting for the actual sources and summary ranges present. A `truncated` row is an excerpt. Use `read_around({roomId,seq,radius?})` to inspect the surrounding exchange. `search_history({query,scope:"group"})` can return related sources where the room's access grants allow it. These calls stay bound to the requesting room's visibility. Chat can revise the shared voice document with `edit_persona({expectedRevision,text})`. Each write uses the revision shown to the model and a stable operation ID.

| Contract | Behavior |
| --- | --- |
| `room:<roomId>` | One serialized conversation. Separate rooms can run concurrently. |
| `job:<jobId>` | One `JobWorkflow({roomId, jobId, objective})` on `clungus-jobs`. The child ID includes the originating room, consumed cursor, model round and tool slot. |
| `start_job({objective})` | Waits for Temporal to record child startup. The child continues independently when its parent rotates. |
| `steer_job({jobId,text})` | Sends `steer({id,text})` to a job in the current room. A receipt confirms acceptance or reports that the job is closing. After five seconds the chat can report the submission as unconfirmed. |
| `pauseRoom()`, `resumeRoom()`, `pauseJob()`, `resumeJob()` | Hold or release workflow dispatch at a model, tool or output boundary. An Activity already dispatched can finish. New inbound messages stay in the room mailbox. |
| Temporal cancellation | Stops the selected job and records a cancellation result. If a shell command was already running, the result calls out the need to inspect its effects. |

Both workflows run one provider step per Activity. Each tool result keeps the original provider call ID and occupies its original position in the assistant's tool batch. Job steering can arrive during inference or command execution. Before dispatching each remaining tool, the job checks for new guidance and records skipped calls. On a final model reply, queued guidance triggers another step. The final job state becomes a room event. Discord delivery goes through the same room outbox as an ordinary reply.

`loadRoom` returns the committed cursor, pending events after it and source context. `finishTurn` atomically advances to the highest event actually presented and enqueues the reply. `loadJobContext` supplies the origin conversation. Both workflows get `read_history({before?,offset?})` and `search_history({query})`. The executor binds the room to each call. Only the job receives `shell({command,cwd?})`. Command Activities receive a stable operation ID and one attempt. A confirmed process failure returns its exit status as output. If the executor cannot establish the outcome, it throws, and the workflow records `needs_attention` and exits. Job state writes must be idempotent and publish a terminal result once.

Room workflows rotate history between turns. Jobs carry the objective, current tool step number, recent complete exchanges and pending steering into the next run. The model input reserves space for tools and the reply. Large exchanges can fall back to per-result excerpts. Earlier model decisions and tool results remain available in Temporal history for the namespace's retention period. Exact Discord events live in the room store independently of Temporal retention.

The runtime's pre-dispatch admission check can return a typed `ControlPaused` or `ControlStopped` failure. A pause schedules a durable backoff and checks new steering before attempting the same operation ID. A stop records cancellation. Both require the worker to establish that it withheld execution.

The provider boundary and ordered tool-result handling follow pi-rs. Temporal records the inputs and results of each Activity and handles child startup and replay. [pi-rs agent loop at the reviewed revision](https://github.com/jhead/pi-rs/blob/0a548a61ea2ed3e8fcbb90cd2cfbea4d7909d7f0/crates/pi-agent/src/agent_loop.rs) · [Temporal child workflows](https://docs.temporal.io/develop/typescript/workflows/child-workflows)
