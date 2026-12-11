# Model turns

The worker calls `modelStep({ messages, tools }, signal?)` once per Temporal model activity. Each call streams one completion from the local OpenAI-compatible server through Pi. Only a completed turn returns to the workflow.

| Setting | Default | Meaning |
| --- | --- | --- |
| `CLUNGUS_MODEL_BASE_URL` | `http://127.0.0.1:9931/v1` | API root of the WSL llama.cpp router, as seen by the worker |
| `CLUNGUS_MODEL` | `qwen3.8-27b` | Exact model alias listed by that router's `/v1/models` |
| `CLUNGUS_INFERENCE_SLOTS` | `2` | Maximum concurrent model turns in the worker process. Match the server's slot count. |

The local Qwen preset runs with a 32,768-token context. The adapter gives Pi that limit and a 4,096-token output ceiling. Pi adjusts the output allowance to fit the prompt. The client uses a fixed placeholder for the SDK's required API key. The server must support streaming Chat Completions and native function calls.

The worker process shares one `createInferenceScheduler()` between its chat and job activity workers. With two slots, a background model turn and a chat turn can run concurrently. Two chats can also overlap. Jobs can occupy at most one slot when capacity is two, leaving room for a new Discord message. With one slot configured, chat and jobs take turns. Each class uses FIFO order. A waiting job gets priority after four chat admissions when a job slot is available. Additional worker processes and direct router clients have independent queues.

## Turn contract

Text-only archive entries use `system`, `user` or `assistant` roles. A workflow continuing a tool turn supplies the private `{role: "model", assistant}` returned by that turn, followed by one `{role: "tool", id, name, content, isError?}` message per call in source order. This preserves the exact call IDs and provider replay data across activity boundaries. Discord receives the separate `text` field, which contains only visible text blocks.

Tool definitions use JSON Schema and default to an object with no additional properties. Pi validates the whole batch and returns normalized arguments before any tool runs. A successful text turn with an empty `calls` array finishes the turn. A tool batch hands control back to the workflow to execute and record each call. Truncation, malformed calls, an empty answer, cancellation, and provider errors fail the activity. The workflow owns the turn budget, retry policy, scheduling and delivery. A crash before Temporal records completion can repeat inference.

## Source decisions

| Source inspected | Code and decision |
| --- | --- |
| [Pi, commit 545060c](https://github.com/earendil-works/pi/tree/545060c53ff0276f18e1a62da286643aa70cac86), [MIT](https://github.com/earendil-works/pi/blob/545060c53ff0276f18e1a62da286643aa70cac86/LICENSE) | Runtime dependency `@earendil-works/pi-ai@1.9.1`. Reuses its [streaming Chat Completions adapter](https://github.com/earendil-works/pi/blob/545060c53ff0276f18e1a62da286643aa70cac86/packages/ai/src/api/openai-completions.ts), transcript normalization, text extraction and [argument validation](https://github.com/earendil-works/pi/blob/545060c53ff0276f18e1a62da286643aa70cac86/packages/ai/src/utils/validation.ts). The [agent loop](https://github.com/earendil-works/pi/blob/545060c53ff0276f18e1a62da286643aa70cac86/packages/agent/src/agent-loop.ts) owns tool execution inside a process. Clungus schedules those steps as Temporal activities. |
| [jhead/pi-rs, commit 0a548a6](https://github.com/jhead/pi-rs/tree/0a548a61ea2ed3e8fcbb90cd2cfbea4d7909d7f0), [MIT](https://github.com/jhead/pi-rs/blob/0a548a61ea2ed3e8fcbb90cd2cfbea4d7909d7f0/LICENSE) | Its [Rust agent loop](https://github.com/jhead/pi-rs/blob/0a548a61ea2ed3e8fcbb90cd2cfbea4d7909d7f0/crates/pi-agent/src/agent_loop.rs) documents why tool-result messages follow the model's call order and why token-limit stops invalidate apparently complete tool calls. The adapter rejects a truncated batch, and the workflow appends results in call order. |
| [BigClungus/gemini-cli, commit 4d51f03](https://github.com/BigClungus/gemini-cli/blob/4d51f03cbee5eb3d75b3693524fcbe8c3748de92/packages/core/src/core/turn.ts), [Apache-2.0](https://github.com/BigClungus/gemini-cli/blob/4d51f03cbee5eb3d75b3693524fcbe8c3748de92/LICENSE) | The existing fork's `Turn.run` emits separate text, function-call and finish events from a Gemini stream. Pi already provides these boundaries for the local inference protocol. |
