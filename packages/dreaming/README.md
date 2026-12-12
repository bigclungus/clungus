# Dreaming

The worker registers the Temporal schedule `clungus-dreams` at six-hour UTC intervals. Each run reviews the preceding 24 hours of live Discord activity. Rooms with no new events since their previous review are skipped. The schedule retains an operator's pause across worker restarts.

Each admitted room or thread gets its own child workflow. It reads consecutive transcript pages, carries a short editable draft through the review, and spends inference capacity at maintenance priority. Newer replies can invalidate a suggestion from an earlier page. Historical imports live in a separate table and cannot trigger a review.

| Result | Publication |
| --- | --- |
| Memory | A room-local note cites original sequence numbers and an exact quote from a human message. A later grounded correction can replace or retire it. |
| Persona | A direct, public, configured guild channel can suggest a revision to the shared voice document. The editor checks its revision so a concurrent human edit wins. |
| Follow-up | The review commits a message to the normal Discord outbox for its original room. |
| Research or fix | A regular steerable job gets the original unresolved human request, room history and a six-hour execution deadline. |

Each room/window has a durable receipt. Memory, messages and work requests are keyed by the originating evidence. A room can produce one proactive message or job per rolling day. Pending replies, intervening conversation, active or recent work, or an operator hold suppress publication. Sending the message and starting the job use the regular delivery and workflow deduplication paths.

Use `temporal schedule describe --schedule-id clungus-dreams` in the worker's namespace to inspect its recent runs. The room workflow histories contain the review activity boundaries. PostgreSQL retains committed outcomes in `clungus_dream_reviews` and source-linked observations in `clungus_dreams`.
