# Operating the Clungus runtime

Discord chat reads the room and its job records. In shell-enabled rooms, chat and jobs both run Bash and file tools in the persistent workspace and share a writable Git checkout at `/var/lib/clungus/workspace/clungus`. Chat has one minute from its first workspace call, including follow-up inference and tool calls. For an extended chat investigation, `start_job` with `followUpHere: true` starts the work in the background and sends the findings to the original conversation. Direct questions to Clungus about recent dream runs also start in the background. At expiry the worker stops the active foreground command and starts a job with the original request and recent tool receipts. The job checks any partial effects before continuing. Once the job starts, the chat model writes an acknowledgement in a tool-free turn with the request, earlier exchanges and job handle. If inference is temporarily rate-limited, chat retries the acknowledgement for that same job. Track, steer, or stop the job from the original conversation.

Chat and job model turns reload `/var/lib/clungus/identity/persona.md` and the memory index at `/var/lib/clungus/identity/memory.md`. The index links to durable files under `/var/lib/clungus/identity/memory/`, and the agent can read a linked file on demand. Both documents live on the work volume. Worker startup runs one deterministic preflight before connecting to Temporal: required directories, a non-empty voice document, a memory index that matches its files, a valid inference config when configured, and the database schema version. The gateway account has no access to identity files, so it only applies and checks the database schema during store initialization. A failed check stops startup with one named `Preflight failed: ...` reason.

The six-hourly `clungus-dreams` workflow reviews recent public conversations and maintains the memory directory after the room reviews. It can write new memory files, replace existing ones, remove stale or irrelevant files, and rebuild `memory.md` from the remaining files so removed links disappear. The Temporal schedule is separate from the worker: `temporal schedule describe --schedule-id clungus-dreams` shows its state.

`clungus-maintenance` is a daily `RunCommand` schedule that runs `node scripts/maintenance.mjs` from the checkout. It verifies live app routes and the expected schedules first, then prunes accepted runtime-inbox archives, workspace scratch files and unreferenced app releases/sockets/units/data, printing a JSON receipt. Worker retention separately prunes old job-run archives, delivered outbox rows and images on a bounded schedule; legacy messages, recall vectors, live events and the command ledger are kept.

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

Before confirmation the host runs a Temporal canary with a fresh challenge. Activities on the chat and job queues each query Postgres and identify the revision they are running. The canary requires both answers and makes no Discord post or inference request. A failed trial restores the preceding runtime. A confirmed candidate gets another check every five minutes; two failed checks with the dependencies available trigger rollback. The guest service manager handles process restarts between checks. When Windows is asleep or the operator is signed out, external checks resume at the next available tick.

Run `infra/vbox/RuntimeSupervisor.ps1 -Canary` for an operator check. From the guest operator account, `sudo /opt/clungus/tools/clungus-promote status` shows the active and previous revisions; `rollback REV` restores the predecessor only if REV is still active. Operator builds continue to use `Deploy.ps1 -RuntimeOnly`. A newer operator base supersedes candidates built against the older one.

Rollback switches executable code. SQL migrations and Temporal command changes must remain compatible with the preceding release and open histories. Keep independent backups of the work volume for data recovery.

After building a candidate, run `CLUNGUS_REPLAY_TEMPORAL_ADDRESS=localhost:7233 node scripts/replay-workflows.mjs` against the deployment's namespace. This replays recorded decisions from open conversations, jobs, and maintenance workflows and samples closed histories. Pass workflow IDs as arguments to check specific incidents. Replay reads Temporal history, executes the candidate workflow code locally, and uses the original activity receipts.
