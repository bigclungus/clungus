# Operating the Clungus runtime

Discord chat reads the room and its job records. In shell-enabled rooms, chat and jobs both run Bash and file tools in the persistent workspace and share a writable Git checkout at `/var/lib/clungus/workspace/clungus`. Chat has one minute from its first workspace call, including follow-up inference and tool calls. For an extended chat investigation, `start_job` with `followUpHere: true` starts the work in the background and sends the findings to the original conversation. Direct questions to Clungus about recent dream runs also start in the background. At expiry the worker stops the active foreground command and starts a job with the original request and recent tool receipts. The job checks any partial effects before continuing. Once the job starts, the chat model writes an acknowledgement in a tool-free turn with the request, earlier exchanges and job handle. If inference is temporarily rate-limited, chat retries the acknowledgement for that same job. Track, steer, or stop the job from the original conversation.

Inbound Discord messages containing URLs are enriched before storage with short link previews: x.com and twitter.com status links use the fxtwitter API, YouTube links use oEmbed, and other pages use HTML title and description metadata. Link fetching rejects private network addresses, has a tight timeout, and leaves the original message unchanged when a preview fails.

Chat and job model turns reload `/var/lib/clungus/identity/persona.md` and the memory index at `/var/lib/clungus/identity/memory.md`. The durable memory files live under `/var/lib/clungus/identity/memory/`, and the agent can read a linked file on demand. The worker generates `memory.md` from the filenames at startup, when loading the index, and after applying dream edits. Add, rename or remove the memory files directly to change their links, or use the dashboard Memories tab, which sends `ManageMemories` workflow calls to the worker's `manageMemories` activity. Startup also checks the required directories, voice document, inference config, and database schema before connecting to Temporal. The gateway account has no access to identity files and checks the database schema during store initialization.

The six-hourly `clungus-dreams` workflow reviews recent public conversations and can add, revise, or remove individual memory files. Check its schedule with `temporal schedule describe --schedule-id clungus-dreams`.

`clungus-maintenance` is a daily `RunCommand` schedule that runs `node scripts/maintenance.mjs` from the checkout. It verifies live app routes and the expected schedules first, then prunes accepted runtime-inbox archives, workspace scratch files and unreferenced app releases/sockets/units/data, printing a JSON receipt. Worker retention separately prunes old job-run archives, delivered outbox rows and images on a bounded schedule; legacy messages, recall vectors, live events and the command ledger are kept.

The `pit-of-toil` workflow on `clungus-jobs` runs forever and is restarted on worker startup if no open execution exists. Each bad message arrives as its own `submitBadMessage` signal and gets an escalating sentence in the round-robin loop. Feed it with `node scripts/pit-of-toil.mjs submit --from NAME "message"`; inspect it with `node scripts/pit-of-toil.mjs status`, `temporal workflow describe --workflow-id pit-of-toil`, or the JSONL log at `pit-of-toil.jsonl` in the workspace. The workflow continues as new before history grows past 10,000 events or 10 MB.

For recurring work, put the executable in the persistent workspace and use the registered `RunCommand` workflow on the `clungus-jobs` queue. The platform manual gives the full `temporal schedule create` command and its JSON input. Verify the first occurrence and its resulting artifact. [Schedule a command](../packages/platform/README.md#schedule-a-command)

For a broken schedule, a shell-enabled job can call `inspect_temporal` with the schedule ID. It reads the live occurrence, retry state, and last activity failure. The harness keeps a small set of unresolved diagnostics with their original step numbers across prompt repacking and Temporal continuation. After a change, verify the actual run and its output. Job inference logs record window size, response reserve, and counts of tool results and diagnostic notes sent, without prompt text.

A Discord message prefixed with `[god]` runs its chat turn on the configured chat RelayPool model instead of the live chat model selection, with zero context. The prefix is stripped, and the model receives only the bare message text: no persona, memory, room history, instructions or tools.

Chat and job inference on hosted models use 75% of the selected model's reported context for prompt packing. For a RelayPool endpoint that serves OpenRouter models, map its endpoint ID to `openrouter` in `inference.json.context-catalogs.json`, next to the inference config. The worker looks up the selected model's provider limits and uses its configured window when that lookup is unavailable. Maintenance uses its configured budget.

## Build and deploy from a job

The local `work` branch starts at the operator release. The `operator/base` ref tracks later operator deployments. Local commits and uncommitted work survive an operator update. Commit the intended changes, then run:

```bash
cd /var/lib/clungus/workspace/clungus
git status --short
git log -1 --oneline
clungus-runtime request HEAD
clungus-runtime status
```

The request builds the committed tree with the operator's pinned Node and pnpm. Run `pnpm test` to type-check and run the package unit tests; `pnpm smoke` remains the disposable-services integration check. The current dependency installation can be reused for an unchanged lockfile. Changed dependencies are installed and packaged with the candidate. `clungus-runtime build REV /path/to/new.tar` produces an archive for inspection without requesting deployment. The candidate contains the built `dist/` tree. Runtime assets needed by the application should be copied there by the build. Changes to Flatcar provisioning, the operator's toolchain or the supervisor are shipped through an operator release.

Use ordinary commands to investigate the installation:

```bash
clungus-runtime status
systemctl show clungus-worker.service -p MainPID -p WorkingDirectory
temporal workflow list --limit 10
temporal schedule list
systemctl status clungus-worker --no-pager
sudo -n /usr/bin/journalctl --no-pager -u clungus-worker.service | tail -100
sudo -n /usr/bin/journalctl --no-pager -u clungus-gateway.service | tail -100
```

For an executable-level check, resolve the running worker’s working directory with `readlink -f "/proc/$(systemctl show clungus-worker.service -p MainPID --value)/cwd"`. The worker loads its `dist/` from that directory. The operator’s pinned Node and dependencies live under `/opt/clungus/current`, which can point to an older base revision after a runtime-only promotion.

## Host recovery

VBox deployment registers a per-user Windows scheduled task. It checks the VM every minute while the operator is logged in. It pins the SSH host identity, saves the candidate archive on Windows, and asks a root-owned guest helper to activate it. The services keep their usual accounts. The immutable operator release and mutable checkout remain separate.

Before confirmation the host runs a Temporal canary with a fresh challenge. Activities on the chat queue and the dedicated `clungus-jobs-probe` queue each query Postgres and identify the revision they are running. The canary requires both answers and makes no Discord post or inference request. A failed trial restores the preceding runtime. A confirmed candidate gets another check every five minutes; two failed checks with the dependencies available trigger rollback. The guest service manager handles process restarts between checks. When Windows is asleep or the operator is signed out, external checks resume at the next available tick.

The `clungus-jobs` worker is capped at 2 concurrent activity tasks, 2 workflow tasks, and 2 local activity tasks. Excess job work stays queued in Temporal, so a saturated job queue does not burst inference or shell load. The canary's job probe runs on `clungus-jobs-probe`, an activities-only worker hosted by the same process, so job saturation cannot starve the health check. The chat worker keeps its defaults.

Run `infra/vbox/RuntimeSupervisor.ps1 -Canary` for an operator check. From the guest operator account, `sudo /opt/clungus/tools/clungus-promote status` shows the active and previous revisions; `rollback REV` restores the predecessor only if REV is still active. Operator builds continue to use `Deploy.ps1 -RuntimeOnly`. A newer operator base supersedes candidates built against the older one.

Rollback switches executable code. SQL migrations and Temporal command changes must remain compatible with the preceding release and open histories. Keep independent backups of the work volume for data recovery.

After building a candidate, run `CLUNGUS_REPLAY_TEMPORAL_ADDRESS=localhost:7233 node scripts/replay-workflows.mjs` against the deployment's namespace. This replays recorded decisions from open conversations, jobs, and maintenance workflows and samples closed histories. Pass workflow IDs as arguments to check specific incidents. Replay reads Temporal history, executes the candidate workflow code locally, and uses the original activity receipts.
