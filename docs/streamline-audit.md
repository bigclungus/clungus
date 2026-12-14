# Clungus streamline audit

Read-only audit. No removals executed. Checkout HEAD `7cc83cf`, active candidate `7cc83cf`, operator base `cebef98`, `origin/main` `e581a8f` (local work is 1 commit ahead).

## Inventory

- Repo: 174 tracked files, 21,566 lines. Packages 651 KB / 11,177 LOC across 9 packages; apps 57 KB / 909 LOC; scripts 182 KB / 3,064 LOC; infra 135 KB / 2,624 LOC; docs 88 KB / 682 LOC. Largest files: `packages/workflows/src/workflows.ts` 1,394 lines, `packages/storage/src/index.ts` 648, `scripts/smoke.mjs` 465.
- Dependencies: 8 runtime deps (`@temporalio/*` x5, `@earendil-works/pi-ai`, `discord.js`, `pg`), 5 dev deps (`esbuild`, `typescript`, types, embedded-app SDK). Shared `node_modules` symlink points at pinned release, 415 MB.
- Services: 12 `clungus*` systemd units. Running: worker, gateway, postgres, temporal, relaypool (26 MB RSS), ranker (37 MB), app-router (19 MB), app-tunnel/cloudflared (32 MB), tailscale; `clungus-voice.timer` fires every minute. Worker 354 MB RSS, gateway 100 MB.
- Temporal: 2 schedules only — `clungus-dreams` (DreamWorkflow, every 6h) and `haiku-daily` (dailyHaikuWorkflow, 04:00 PT). Job/chat queues, `RunCommand` workflow registered. 15 recent workflows listed, mostly long-lived per-room/thread ConversationWorkflows; oldest open ~1 day.
- Postgres: 19 user tables, 77 MB. Biggest: `clungus_legacy_messages` 42,659 rows / 30 MB; `clungus_recall_vectors` 45,449 rows / 23 MB; `clungus_job_runs` 175 rows / 5.6 MB; `clungus_discord_images` 19 rows / 3.2 MB; `clungus_discord_history` 1,587 rows / 2.9 MB; `clungus_events` 784; `clungus_outbox` 784; `clungus_jobs` 35; `clungus_legacy_grants` 382; `clungus_dreams` 8. Command ledger `/var/lib/clungus/state/commands.sqlite` is 14 MB.
- Jobs: `clungus_jobs` 35 rows — 18 completed, 6 failed, 6 cancelled, 3 needs_attention, 1 running, 1 waiting. 175 job_runs.
- Identity/memory: `persona.md` 686 bytes; `memory.md` 68 bytes with one link; `memory/meme-culture.md` 341 bytes that only points at repo `docs/meme-culture.md` (14 KB); `persona.md.edits.sqlite` 45 KB. Only `persona.md` and memory index load each turn; memory files are on-demand.
- Config: `/var/lib/clungus/config` has 1 live `inference.json` plus 18 backups/sidecars with at least three naming conventions (`.before-*`, `.chat-model`, `.reasoning.json`, hidden `.inference-before-*`). 4 endpoints: relaypool, trashcan-vision, discord-voice, openrouter-deepseek.
- Apps: one public route (`clungus` in `/var/lib/clungus/apps/routes`), but 14 release snapshots, 11 app data dirs, and 13 per-release systemd user units remain, including test/retired names (`platform-check`, `big-chungus`, `chungus`, `clungus-page`, `clungus-nouveau`, `clungus-about`, `clungus-app`). App data is tiny (~60 KB total).
- Voice: `/var/lib/clungus/voice` has `activate.mjs` (6 KB) plus `activate.retries.mjs` and `activate.before-retry.mjs` (10 KB stale variants), `active.json`, and a 1-minute timer.
- Workspace scratch outside repo: `/var/lib/clungus/workspace/grugbrain.html` 35 KB, `grugbrain.txt` 28 KB, `tmp-fetch.js` 1.3 KB.
- Disk outside repo: retained-runtimes 2.8 GB (5 dirs), retained-releases 2.3 GB (4 dirs), runtime-releases 887 MB, runtime-inbox 791 MB (36 tars, two at 381 MB each), `/opt/clungus/releases` 2.9 GB (10 dirs). Home: `.local/share/pnpm` 436 MB, `.cache/pnpm` 100 MB. Total release/inbox/cache weight ~10 GB. RelayPool binary 60 MB. Git 32.5 MB pack, 704 commits, 35 `operator/*` remote branches.
- Scripts: 16 smoke/replay scripts (3,064 LOC); only `smoke.mjs` and `discord-model-replay.mjs` are referenced outside `scripts/`; most have no package.json entry or CI hook.
- Docs: 10 files; operational set is runtime, virtualbox, vm-recovery, local-services. Historical/research logs are ~75 KB (`source-inventory`, `harness-research`, `harness-field-review`, `harness-reference-review`, `discord-feedback`).
- Dead/duplicate leads: `packages/operator/src/cli.ts` is the only unreferenced package entry (it is the operator binary entry, expected); `job-card` definitions are split across `packages/core`, `packages/discord`, `packages/runtime`; `workflows.ts` is a 1,394-line monolith. No obviously unused package.

## Opportunities ranked by payoff

1. **Cut artifact/cache bloat (~10 GB, no behavior change).** Prune `/var/lib/clungus/runtime-inbox` tars after acceptance, retain only active + previous in `retained-releases`, `retained-runtimes`, `/opt/clungus/releases`, and trim pnpm store/cache (~536 MB). Leave the active release and one rollback copy.
2. **Retire stale app versions/services (~14 snapshots, 13 user units, 10 dead app data dirs).** One route exists (`clungus`); remove old release snapshots and test-app units/data after confirming nobody references them. Keep router/tunnel, current route, previous snapshot.
3. **Clean config clutter and regularize inference changes (18 sidecar/backup files).** One canonical `inference.json` plus a small validated backup ring; fold `.chat-model`, `.job-model`, `.vision-model`, `.reasoning.json`, `.relay-pools.json`, `.context-catalogs.json`, `.model-limits.json` sidecars into explicit schema fields or a documented operator command. This removes the main source of ad-hoc choices.
4. **Cut scratch and stale voice scripts (~63 KB workspace, 10 KB voice variants).** Delete `tmp-fetch.js` and grugbrain dumps; keep one voice activation script and archive/remove `activate.retries.mjs` / `activate.before-retry.mjs`. Keep the 1-minute timer only if it is doing useful adapter checks; otherwise move to event-driven activation.
5. **Simplify docs and tests (scripts 3,064 LOC, docs 10 files).** Keep 4 operational docs; move historical research/reviews out of `docs/` or delete. Either wire smoke/replay scripts into one `pnpm test` command or remove superseded ones; leave `runtime.md`, `virtualbox.md`, `vm-recovery.md`, `local-services.md` alone.
6. **Prune database retention (77 MB now, grows unpruned).** Add TTL/size caps for `clungus_job_runs`, `commands.sqlite`, `clungus_discord_images`, events/outbox older than N days; keep `clungus_legacy_messages` and recall vectors unless memory recall proves they are unneeded. This is low-risk and reversible via backup.
7. **Merge identity storage path.** `memory/meme-culture.md` is a 341-byte pointer to repo `docs/meme-culture.md`. Put the real content in `identity/memory/` (single source) or let the index link straight to the repo doc; one hop, one owner.
8. **Leave alone:** core Temporal conversation/job workflows, Postgres schema migrations, arena/operator release flow, gateway delivery, relaypool service, `RunCommand`/app platform, `persona.md` edit journal, and the shared `node_modules` mechanism. These are load-bearing; changing them buys little and risks chat/job delivery.
9. **Git hygiene (optional):** prune 35 merged/abandoned `operator/*` remote branches and push local `7cc83cf` if it is intended to be remote HEAD; no code cut implied.

## REGULARIZE

Make behavior routine and predictable; no new features needed. Ad hoc today -> fixed rule:

| Ad hoc today (observed) | Regular rule to adopt |
| --- | --- |
| 18 config backups/sidecars with 3 naming styles; hand-edited `inference.json` | One schema-validated config, one operator edit command, atomic write, last 3 snapshots, startup validation |
| `persona.md` changed at 19:16 via edit journal; memory is a 341-byte pointer to a repo doc; memory index has 1 entry | One memory shape under `identity/memory/`, deterministic `memory.md` rebuild every dream, no pointer wrappers |
| Scratch files in workspace root (`grugbrain.*`, `tmp-fetch.js`) and 3 voice activate scripts | Scratch only in `/tmp`; one live activation script per service |
| 16 smoke/replay scripts, most with no hook; checks chosen case by case | One `pnpm test` command that runs typecheck plus the live set; retire the rest |
| One-off jobs and manual cleanup of releases/apps/config/DB | One `clungus-maintenance` RunCommand schedule with a checked-in script, fixed cadence, receipt |
| 14 app snapshots / 13 per-release units / 11 app data dirs for 1 live route | Auto-retain current + previous per active route; remove test apps at retirement, not later |
| 35 remote `operator/*` branches, local work 1 commit ahead of origin/main | Push deployed commit; prune merged branches on a fixed step |
| Result/report shape varies by job | Fixed receipt: change, commit/artifact, verification, risk; chat in voice doc |

Operating rules for savant consistency:

- Prefer the existing entry point, schedule, file, and command. A new one needs an owner, cadence, and verification command before it ships.
- One source of truth per fact. If two places claim it, collapse before adding features.
- Deterministic order and bounded output for memory, prompts, config, logs, and cleanup scripts.
- No silent partial state: preflight fails loudly with one named reason.
- Same request gets same path and same receipt shape every time; variations need an explicit reason.

Make behavior routine and predictable; no new features needed:

- **Config edits become one pipeline.** Today: hand-edited JSON, timestamped backups, single-key sidecars, hidden `.before-*` files. Make: one schema-validated `inference.json`, one operator command to change a model/pool, atomic write, keep last 3 snapshots, startup validation. No ad-hoc edits.
- **Startup self-check becomes fixed.** One deterministic preflight on worker/gateway start: load `persona.md`, rebuild/verify `memory.md` index, validate inference config, verify DB migration version, check required dirs. Fail loudly with one named reason; no silent partial load.
- **Memory convention becomes one shape.** Every durable memory is one file under `identity/memory/<topic>.md`; `memory.md` is rebuilt deterministically; no pointer-wrapper files and no duplicate content in repo docs. Dream writes follow the same template and index rebuild every run.
- **Habits get fixed cadence, not one-off jobs.** Add one `clungus-maintenance` RunCommand schedule (e.g. daily or weekly) that runs a checked-in script: prune retention, apply DB TTL, delete scratch, verify schedules/services, report a receipt. Use the existing `clungus-jobs` queue and `RunCommand`; verify first occurrence.
- **One test command.** Make `pnpm test` run `tsc --noEmit` + the live smoke set; retire or archive scripts not in that set. No ad-hoc script picks per change.
- **One app release policy.** App platform keeps current + previous snapshot per active route; publish/rollback removes the third-oldest automatically. One canonical `clungus-app` route list; test apps get removed, not left running.
- **One workspace layout.** Repo plus identity only. Scratch goes to `/tmp`; no downloads or one-off scripts in workspace root.
- **One deploy bookkeeping rule.** After a successful deploy, push the deployed commit and prune merged operator branches; keep `origin/main`, local `work`, and active candidate traceable in one line.
- **One reporting shape.** Job results use the same short receipt shape: what changed, commit/artifact, verification command and result, open risk. Chat stays in voice doc (3 lines, no punctuation); the durable audit/receipt lives in a file.
- **Fewer choices, deeper execution.** Default to the existing schedule/entry point for recurring work; only create a new schedule, service, or file when no existing one fits. Every new recurring thing must have an owner, cadence, and verification command before it ships.
