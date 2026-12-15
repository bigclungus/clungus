# Clungus

Clungus is a persistent Discord agent. Every admitted channel and thread gets its own Temporal conversation workflow. They share one identity. Clungus can hand a long task to a background job, keep talking, and switch inference providers while the conversation and job histories stay intact.

| Piece | What runs |
| --- | --- |
| [Discord gateway](packages/discord/) | Captures messages, including banter, in allowed channels and their threads. Sends a reply only to the destination saved at intake. |
| [Conversation memory](packages/storage/) | PostgreSQL keeps original messages, reply links, cited summaries, job state and imported Discord history. Each turn retrieves relevant exchanges from the rooms it can recall. |
| [Dreaming](packages/dreaming/) | A Temporal schedule reviews the last 24 hours every six hours. Clungus can revise a memory or its voice, revisit an open question in its thread, or start a job. |
| [Conversation and job workflows](packages/workflows/) | Each model turn and tool invocation runs as an activity. Chat can start and steer multiple jobs using ordinary messages. Completed jobs report back through their room. |
| [Inference harness](packages/harness/) | Routes each model turn to a configured endpoint with available capacity. Chat and jobs have separately selectable pools. |
| [Clungcraft](docs/clungcraft.md) | Runs Minecraft missions on a dedicated Temporal queue with a local llama.cpp model and a live browser overlay. |
| [Shell and schedules](packages/platform/) | Jobs run commands on the worker VM. Apps use ordinary service managers. Temporal schedules can invoke the same shell executor. |
| [Public apps](infra/apps/README.md) | Jobs publish and roll back HTTP services at `https://apps.clung.us/<name>/` with the `clungus-app` shell command. |
| [Operator](packages/operator/) | An independent CLI holds new effects, stops jobs, inspects deliveries and records known-good releases. |
| [VirtualBox deployment](docs/virtualbox.md) | Updates the runtime inside the running guest, or recreates a Flatcar guest with the existing work disk for OS changes and recovery. |

## Run locally

Install the Node version in `.node-version` and the pnpm version in `package.json`. Start PostgreSQL and Temporal and check that the worker can reach the inference endpoint you selected. [Local services and Tailscale setup](docs/local-services.md)

```powershell
Copy-Item .env.example .env
pnpm install --frozen-lockfile
pnpm build
pnpm operator init
```

Set `DISCORD_TOKEN` and the comma-separated `CLUNGUS_DISCORD_CHANNEL_IDS` in `.env`. Enable the bot's **Message Content Intent** in Discord. Grant it the permissions to read and send in the intended destinations, including threads. Each parent channel on the allowlist admits its child threads. Configure the same list in the worker so a thread can recover its original parent starter message. [Discord adapter setup](packages/discord/README.md)

Run `pnpm worker` and `pnpm gateway` in separate terminals. The worker runs both Temporal queues in one process so chat and jobs share endpoint capacity. Set `CLUNGUS_INFERENCE_CONFIG` to a writable copy of the example and replace that file to switch pools at runtime. Set `CLUNGUS_PERSONA_FILE` to supply the same character description across backends. [Example inference config](config/inference.example.json) · [Provider configuration](packages/harness/README.md)

Shell is opt-in. To enable it, set `CLUNGUS_ENABLE_SHELL=true`, `CLUNGUS_WORKSPACE`, `CLUNGUS_STATE_DIR` and `CLUNGUS_SHELL_CHANNEL_IDS` on the worker. **Everyone who can post in a shell-enabled channel or its threads can influence work running with the worker account's privileges.** Restrict those Discord channels to the people you trust with that account. Temporal callers who can start `RunCommand` on the jobs queue also have shell access. Keep Temporal private and the command ledger on persistent storage. [Shell execution](packages/platform/README.md)

## What survives a restart

For an application release on an existing VirtualBox guest, pin the release archive and its SHA-256 in the deployment profile and run `pwsh -NoProfile -ExecutionPolicy RemoteSigned -File infra/vbox/Deploy.ps1 -RuntimeOnly`. The worker and gateway restart in sequence. PostgreSQL, Temporal and Tailscale keep running. Use `-Replace` for a new guest root.

A restarted chat worker replays its workflow and drains the unread room messages in PostgreSQL. Each model turn gets a token-budgeted tail of verbatim conversation, older summaries with references, related exchanges and job state. The model sees where history was omitted and can page back to the originals. Old Discord history enters through the operator's archive importer. A recall grant controls where Clungus can use that history. Imported messages never enter the live inbox.

The worker indexes messages locally with the pinned [Model2Vec potion-base-8M encoder](https://huggingface.co/minishlab/potion-base-8M). Linux releases include the weights. For development, run `bash infra/incus/fetch-embeddings.sh config/embeddings` or set `CLUNGUS_EMBEDDING_DIR` to an existing copy. Keyword lookup works while the index builds. The shared voice document, its edit journal, the `memory.md` index and its linked memory files belong on the persistent work disk. [Room prompt and history tools](packages/workflows/README.md) · [Dream reviews and follow-ups](packages/dreaming/README.md)

A shell command records its operation ID before launching. If the worker disappears between launch and recording the result, the job flags the command for inspection. Discord deliveries with an uncertain result are also parked for inspection. A VM rollback requires checking receipts against effects already visible in Discord, deployed services and files. [Recovery procedure](docs/vm-recovery.md)

## Source and verification

The [original repository inventory](docs/source-inventory.md) traces the old system. The [harness research](docs/harness-research.md) and package notes identify the sources used in the rebuild.

`pnpm test` type-checks the tree and runs the package unit tests. `pnpm check` type-checks only. After building, `pnpm smoke` exercises thread routing, worker replay, job steering and outbox delivery against disposable PostgreSQL and Temporal instances. Set `CLUNGUS_SMOKE_DATABASE_URL` and `CLUNGUS_SMOKE_TEMPORAL_ADDRESS` to those instances. The smoke uses scripted model decisions and an in-memory Discord destination.
