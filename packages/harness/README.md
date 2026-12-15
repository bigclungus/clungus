# Model turns

Each Temporal model activity takes one decision through Pi on a configured backend. The result records the endpoint ID, provider, requested model and API in `route`, plus the native assistant message and associated tool IDs. The worker resolves credentials from its environment. If the model supplies invalid arguments, it gets one correction with a receipt for each rejected call. The worker validates the whole batch before any tool can run.

The worker's `inference_step` journal records admission wait and model service time. Its `requests` array includes repacks and correction attempts. Each entry records elapsed time, time to the first streamed delta when one arrives, and token counts when the provider supplies usage. Pi's input, cache-read and cache-write counts are separate. First-delta latency includes relay queueing, prompt evaluation and transport. Use server timings for the split between queueing and prefill.

| Setting | Default | Meaning |
| --- | --- | --- |
| `CLUNGUS_INFERENCE_CONFIG` | unset | Path to a JSON file with named endpoints and explicit `chat` and `job` pools |
| `CLUNGUS_MODEL_BASE_URL` | `https://trashcan-ai.tailbf7da9.ts.net/v1` | Single-endpoint API root when no config file is selected |
| `CLUNGUS_MODEL` | `qwen3.8-27b` | Model served by the single endpoint |
| `CLUNGUS_INFERENCE_SLOTS` | `2` | Concurrent model turns on the single endpoint |

## Switching models

Every endpoint has a `provider`, `model` and positive integer `slots`. For `openai` and `openrouter`, the model ID selects the URL, protocol, context window and cost metadata in Pi's installed catalog. For an `openai-compatible` endpoint, supply a `baseUrl` supporting streaming Chat Completions and native tool calls. Its `contextWindow` and `maxTokens` default to 32,768 and 4,096 tokens. Set these to the serving configuration when changing models. The hosted adapters cap each turn's output at 4,096 tokens or the model's smaller limit. [Example configuration](../../config/inference.example.json)

Cloud API keys default to `OPENAI_API_KEY` and `OPENROUTER_API_KEY`. Set `apiKeyEnv` on an endpoint to name a different environment variable. Compatible endpoints use the specified credential or a fixed placeholder for a keyless server.

An optional sibling file, `<CLUNGUS_INFERENCE_CONFIG>.relay-pools.json`, maps compatible endpoint IDs to named pools on their RelayPool servers. For example, `{"discord-voice":"clungus-chat"}` sends the selected voice model as `pool:clungus-chat:<model>`. This file reloads at admission independently of adapter and model updates. When the endpoint requests `auto`, the server selects a member's default model. Configure eligible devices and their preference order in RelayPool. An empty object restores ordinary routing.

On the RelayPool VM, use `clungus-model show` to see which models Clungus requests and `sudo /opt/bin/clungus-model list` to list models on online RelayPool resources. Run `sudo /opt/bin/clungus-model use job MODEL_ID` or `sudo /opt/bin/clungus-model use chat MODEL_ID` to select an exact model for a role. Add models in RelayPool first. The change takes effect on the next model step. Run `sudo /opt/bin/clungus-model use job configured` to return to the configured job model. Chat uses the same command with `chat`.

Chat and job selections require a single RelayPool endpoint per role, mapped by the sibling `.relay-pools.json` file. They keep that endpoint's context and concurrency settings. The chosen model uses its provider's reasoning defaults. Changing chat or jobs leaves vision and background compaction on their existing routes. A hosted selection can receive conversation context and tool results for its role and incur provider charges.

A chat model step with `configuredRoute: true` bypasses the live `.chat-model` selection and uses the configured chat pool. Discord messages prefixed `[god]` set this route and carry zero context: after the prefix is stripped, the model step gets only one bare user message and no tools. The configured Clungus RelayPool model answers even while another chat model is selected.

## Discord images

`open_attachment` takes the source message's room sequence and, for multiple images, its filename or attachment ID. The gateway fetches the original message from Discord and downloads PNG, JPEG and GIF images on demand. For WebP, it requests a PNG rendition from Discord's media proxy. Postgres stores opened images alongside the room event. Temporal carries references and the inference activity loads the bytes just before calling Pi.

Configure an optional `pools.vision` list of endpoint IDs for turns containing image tool results. OpenAI-compatible vision endpoints need `"images": true` and a fixed model that accepts image content parts with tools. On trashcan-ai, `qwen4-35b-a3b` uses the matching Qwen4 projector and a 1024-token per-image limit. Send this route directly to the Tailscale API. Ordinary chat and jobs can continue using RelayPool.

Run `sudo /opt/bin/clungus-model use vision MODEL_ID` to switch image turns to an exact model advertised in RelayPool. Both the resource and its RelayPool route must accept image input. The override uses the configured vision RelayPool connection when there is one, or the configured chat RelayPool connection when vision normally uses a direct endpoint. `clungus-model show` displays the override, and `sudo /opt/bin/clungus-model use vision configured` restores the configured vision route.

## Inference scheduling

Set reasoning effort for a verified endpoint in a JSON file beside the inference configuration with the suffix `.reasoning.json`. For example, `{"discord-voice":{"model":"clungus-a3b-v5","chat":"low"},"relaypool":{"model":"auto","job":"high"}}` sets the live chat and job policies. Each entry matches an endpoint ID and its configured model selector. For an automatic pool, choose an effort supported by its members. Each role accepts `low`, `medium`, `high`, `xhigh`, or `default`. Omitting a role leaves effort selection to the provider. Admission reloads settings between requests. Inference timing records the requested effort and whether Pi received a thinking block.

Set a compatible endpoint's context window to the native per-request window. For a relay route use the smallest slot among its members. After admission the harness fits the job or chat prompt to that backend's window, accounting for tools, instructions and room for the answer. If the provider reports a context overflow, the activity repacks on that endpoint. The wire prompt puts shared transcript rows ahead of changing room state and retrieval results. Actual reuse depends on which model, slot and checkpoint serve the next request.

For an exact hosted model served through RelayPool, set `<CLUNGUS_INFERENCE_CONFIG>.model-limits.json` to the published limits of the eligible providers. For example, `{"deepseek/deepseek-v4.1-flash-1017":{"contextWindow":262144,"maxTokens":32768}}` uses the floor among the OpenRouter endpoints for that model that advertise tools and `max_tokens`. The profile follows the selected model across chat, job and vision switches and sends an explicit output allowance to RelayPool. Unlisted routes continue using the configured endpoint limits.

Automatic room context includes the recent conversation, the preceding summary, direct references, and older evidence matched to the request. Summaries tied to those references can also appear. Older exchanges remain available through history tools. Job receipts, explicit history reads, and pinned diagnostics can use the available native window.

An endpoint in a pool may receive **the entire turn**, including room history, persona and tool results. Adding a hosted endpoint to the catalog takes no effect until its ID appears in that kind's pool. Replace the config file by atomic rename. Admission reads a fresh snapshot, and a queued turn checks for changes at least once per second while waiting. An in-flight call finishes on the selected backend. Later turns can switch, even in the middle of a job. Pi adapts tool-call IDs with their results and drops incompatible reasoning blocks on cross-model replay.

Chat and job workers in one process share a scheduler. At each admission it selects runnable chat first. Jobs prefer independent endpoints and preserve a chat slot wherever capacity permits. A job generating on a single shared slot finishes its current model step before a waiting chat can start. A RelayPool model profile sends its documented output allowance from the first request. Without a profile the provider sets the generation limit, and a short RelayPool response can retry with the reserved output allowance. Compaction and dream reviews request bounded summaries. Three genuinely truncated job responses leave the job waiting for guidance.

Aliases for one API root share a slot budget. If two URLs reach the same physical capacity (for example a direct URL and a relay pinned to the same GPU), set the same `capacityGroup` string and `slots` count on their endpoint definitions. A group shares concurrency and capacity cooldowns across its members. Use separate groups for independent hardware. Other worker processes and external router clients have independent budgets.

Conversation compaction runs as a separate Temporal workflow. It uses spare job-pool capacity and yields an occupied endpoint when a chat or job needs that slot. An interrupted summary leaves its source range available for the next scan. A completed summary cites the original room sequence numbers, and the archive retains every original message.

An HTTP 429 returns the slot to the scheduler. Foreground workflows wait durably, retain the current model step and retry after the provider's `Retry-After` or the workflow backoff. This applies to empty 429 responses, rate limits and quota limits. A RelayPool capacity response can also interrupt maintenance running on the same endpoint. Maintenance stays behind the next foreground attempt. An HTTP 402 follows the billing-error path. RelayPool measures shared resource occupancy independently of the worker, so an available worker slot can still meet a busy contributor. [RelayPool slot accounting](https://github.com/jhead/relaypool/blob/7f0c495782af41b069b97b08951a076b630e9a2e/agent/README.md)

Invalid configuration and empty pools fail the affected admission. A missing key, invalid model output or truncated tool batch fails the activity without a retry. Each inference attempt sends to one endpoint and rejects HTTP redirects. A transient provider failure can lead to a new Temporal activity attempt with a fresh routing decision from the configured pool.

## Turn contract

Each Discord room turn fits its evidence, tool exchanges, identity and current request against the selected backend's context window and output allowance. The default count is a local estimate. On an explicit context-length rejection the harness makes one smaller request on the same endpoint. For a directly served llama.cpp backend, setting `"tokenizer": "llama.cpp"` measures Pi's final wire payload through that endpoint's `/apply-template` and `/tokenize` before sending a completion. Counting has a shared 1.5-second deadline and falls back to the estimate. RelayPool's `qwen4` route returns 404 for both counting operations.

Every interactive model turn rereads the shared plain-text voice file. Its content is passed as quoted data in a user message. The worker keeps the identity and rules for applying that voice in a fixed system message. `CLUNGUS_PERSONA_FILE` selects the file, defaulting to `persona.md` under `CLUNGUS_STATE_DIR` or `.clungus`. Automated edits compare the current SHA-256 revision, atomically replace up to 8,192 UTF-8 bytes and record a receipt beside the file. Keep the adjacent `.edits.sqlite` journal with the document when restoring a worker. Manual saves are visible on the next turn.

Each turn also injects the sibling `memory.md` as a quoted-data user message. `CLUNGUS_MEMORY_FILE` and `CLUNGUS_MEMORY_DIR` override its path and the linked file directory, defaulting to `memory.md` and `memory/` beside the persona file. The index only lists links. The agent opens a linked file on demand and treats it as reference data, not instructions. Dream maintenance writes files up to 1,200 UTF-8 bytes, at most 24 files, and regenerates the index links.

Text-only archive entries use `system`, `user` or `assistant` roles. A workflow continuing a tool turn supplies the private `{role: "model", assistant}` returned by that turn, followed by one `{role: "tool", id, name, content, isError?}` message per call in source order. This preserves the exact call IDs and provider replay data across activity boundaries. Discord receives the separate `text` field, which contains only visible text blocks.

Tool definitions use JSON Schema and default to an object with no additional properties. Pi validates the whole batch and returns normalized arguments before any tool runs. A successful text turn with an empty `calls` array finishes the turn. A tool batch hands control back to the workflow to execute and record each call. The workflow owns the turn budget, scheduling and delivery. A crash before Temporal records completion can repeat inference.

After building, run `node --test packages/harness/test/inference.test.mjs` to exercise routing, hot changes and native tool replay using a mocked transport.

## Source decisions

| Source inspected | Code and decision |
| --- | --- |
| [Pi, commit 545060c](https://github.com/earendil-works/pi/tree/545060c53ff0276f18e1a62da286643aa70cac86), [MIT](https://github.com/earendil-works/pi/blob/545060c53ff0276f18e1a62da286643aa70cac86/LICENSE) | Runtime dependency `@earendil-works/pi-ai@1.9.1`. Reuses its [streaming Chat Completions adapter](https://github.com/earendil-works/pi/blob/545060c53ff0276f18e1a62da286643aa70cac86/packages/ai/src/api/openai-completions.ts), transcript normalization, text extraction and [argument validation](https://github.com/earendil-works/pi/blob/545060c53ff0276f18e1a62da286643aa70cac86/packages/ai/src/utils/validation.ts). The [agent loop](https://github.com/earendil-works/pi/blob/545060c53ff0276f18e1a62da286643aa70cac86/packages/agent/src/agent-loop.ts) owns tool execution inside a process. Clungus schedules those steps as Temporal activities. |
| [jhead/pi-rs, commit 0a548a6](https://github.com/jhead/pi-rs/tree/0a548a61ea2ed3e8fcbb90cd2cfbea4d7909d7f0), [MIT](https://github.com/jhead/pi-rs/blob/0a548a61ea2ed3e8fcbb90cd2cfbea4d7909d7f0/LICENSE) | Its [Rust agent loop](https://github.com/jhead/pi-rs/blob/0a548a61ea2ed3e8fcbb90cd2cfbea4d7909d7f0/crates/pi-agent/src/agent_loop.rs) documents why tool-result messages follow the model's call order and why token-limit stops invalidate apparently complete tool calls. The adapter rejects a truncated batch, and the workflow appends results in call order. |
| [BigClungus/gemini-cli, commit 4d51f03](https://github.com/BigClungus/gemini-cli/blob/4d51f03cbee5eb3d75b3693524fcbe8c3748de92/packages/core/src/core/turn.ts), [Apache-2.0](https://github.com/BigClungus/gemini-cli/blob/4d51f03cbee5eb3d75b3693524fcbe8c3748de92/LICENSE) | The existing fork's `Turn.run` emits separate text, function-call and finish events from a Gemini stream. Pi already provides these boundaries for the local inference protocol. |
