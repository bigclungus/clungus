# Dreaming

The worker registers the Temporal schedule `clungus-dreams` at six-hour UTC intervals. Each run reviews the preceding 24 hours of live Discord activity. Rooms with no new events since their previous review are skipped. The schedule retains an operator's pause across worker restarts.

Each admitted room or thread gets its own child workflow. It reads consecutive transcript pages, carries a short editable draft through the review, and spends inference capacity at maintenance priority. Newer replies can invalidate a suggestion from an earlier page. Historical imports live in a separate table and cannot trigger a review.

| Result | Publication |
| --- | --- |
| Memory | A room-local search hint points to the original human message. When that message is relevant to a turn, chat sees the speaker and their verified quote. A later correction can replace or retire the note. |
| Persona | A direct, public, configured guild channel can suggest a revision to the shared voice document. The editor checks its revision so a concurrent human edit wins. |
| Follow-up | The review checks the room's delivery receipts and the cited exchange before queueing a public check-in. A confirmed answer to the anchor's turn suppresses a repeat. |
| Research or fix | A regular steerable job gets the original unresolved human request and room history. The review checks for existing work owned by the room or linked to its thread. |
| Memory files | After the room reviews, one maintenance step reads the public recent conversations and the memory directory. It can add or replace short files, remove stale or irrelevant ones, and regenerates `memory.md` so its links match the files that remain. |

Each room/window has a durable receipt. Memory, messages and work requests are keyed by the originating evidence. A room can produce one proactive message or job per rolling day. Pending replies, intervening conversation, active or recent work, or an operator hold suppress publication. Sending the message and starting the job use the regular delivery and workflow deduplication paths.

The memory maintenance step is recorded in the root DreamWorkflow history after the room children and uses the same `clungus-dreams` schedule. Its files default to `memory/` and `memory.md` beside `CLUNGUS_PERSONA_FILE`.

Use `temporal schedule describe --schedule-id clungus-dreams` in the worker's namespace to inspect its recent runs. The room workflow histories contain the review activity boundaries. PostgreSQL retains committed outcomes in `clungus_dream_reviews` and source-linked observations in `clungus_dreams`.
