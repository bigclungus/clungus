# Run Clungcraft on Temporal

Use this worker for one Minecraft bot. It runs independently of Discord, PostgreSQL, and the regular chat and job workers. The Clungus inference scheduler admits each decision on a dedicated local llama.cpp slot. The Clungcraft adapter supplies the same constrained generation, prompt packing, memory and validated bot controls as its standalone runner.

## Start a mission

Use Node 22.19 or newer with native TypeScript loading enabled, pnpm, Bun, the Temporal CLI and a compatible Minecraft Java server. Run `bun install` and `bun run build` in the Clungcraft checkout. Restart an older daemon to enable action progress, session validation and life tracking. The worker imports `agents/local/temporal.ts` from `~/dev/clungcraft`. Set `CLUNGCRAFT_DIR` to use another checkout. The adapter revision must export protocol 1.

In the Clungus checkout, build and start a local development service if you do not already have one.

```sh
pnpm install --frozen-lockfile
pnpm build
mkdir -p .clungus
temporal server start-dev --ip 127.0.0.1 --db-filename .clungus/temporal.db
```

In a second terminal, start the worker. This example manages a bot on an offline-mode server and reconnects it as needed. Omit the Minecraft connection options to use a daemon you already connected, including a Microsoft-authenticated session.

```sh
pnpm craft worker --host 127.0.0.1 --port 25565 --username Scout --context 1024
```

In a third terminal, issue a mission. Run the overlay separately so it can stay open across missions.

```sh
pnpm craft start --goal "Make a stone pickaxe from scratch." --until stone_pickaxe=1
pnpm craft status
pnpm craft overlay --port 8765
```

Add `http://127.0.0.1:8765/` as a transparent browser source, 400 × 720 or larger. The overlay can also start first and wait for the initial mission. To try another goal, wait for completion or stop the first mission.

```sh
pnpm craft start --goal "Survive the night. Seek shelter and wait inside until dawn." --until dawn --turns 100 --wait
```

- `--until ITEM=COUNT` checks actual inventory before planning and after each batch. `--until dawn` needs a night observation at 13000–22999 ticks and a later daylight observation in the same life. A death or daemon replacement during that night invalidates it. Starting late or skipping time can shorten this check. Without a condition, the mission runs until stopped.
- `--turns N` pauses after N decisions. `pnpm craft resume` grants another N decisions. `--wait` prints the snapshot at a pause or terminal state. `pnpm craft pause` and `pnpm craft stop` take effect at a safe boundary. A dispatched batch can finish. Pausing does not freeze Minecraft or disconnect the bot.
- `TEMPORAL_ADDRESS` and `TEMPORAL_NAMESPACE` default to `127.0.0.1:7233` and `default`. Use a trusted service. Mission text, model decisions, actions and observations enter Temporal history. The overlay omits connection settings, chat and raw prompts.
- `CLUNGCRAFT_BOT` selects the workflow ID and queue `clungcraft-<name>` for all commands. Use one worker and one controller per daemon. The default uses `/tmp/clungcraft.sock`, other names use `/tmp/clungcraft-<name>.sock`. Override with `CLUNGCRAFT_SOCKET` for the worker and bot CLI. Stop a previous controller before handing its bot to another.
- The worker defaults to `Qwen4-35B-A3B` at `http://127.0.0.1:18082/v1`. Use `--model` and `--url` or `CLUNGCRAFT_MODEL` and `CLUNGCRAFT_URL`. The endpoint must be loopback and support llama.cpp template rendering, tokenization and grammar. The scheduler uses a single slot per worker process. It ignores hosted routing settings. `--context` accepts 1024–8192 tokens including 96 reserved for output. The overlay costs no model tokens.

## Workflow and overlay contract

`ClungcraftWorkflow` owns the mission, turn budget, timers and bounded memory. It schedules `craftObserve`, `craftPlan` and `craftExecute` activities. The final batch observation usually supplies the next frame. A stale frame is refreshed, a batch over 30 seconds from its observation is discarded, and a changed daemon rejects an old session. Execution gets one attempt. Lost acknowledgements leave the action outcome unknown and force a fresh observation before replanning. This does not guarantee exactly-once effects. Check the world before repeating a placement or craft.

Every 64 cycles, or sooner on a Temporal history warning, Continue-As-New carries the mission, condensed memory, latest snapshot and remaining turn allowance into a fresh run. The overlay run ID stays stable across that chain. Restart workers with the same bot name, socket and connection. The standalone JSON checkpoint is independent.

Use the `craftStatus` query for a complete snapshot or `craftUpdates(runId, seq)` for the latest changes, retained for up to 24 snapshots in the current workflow run. The overlay polls this query every 250 ms. Its loopback HTTP server exposes `GET /state` as JSON and `GET /events` as Server-Sent Events, with one full snapshot on connection and on each update. Subscribers can resume from the latest state. Use Temporal history for a full audit.

See [the TypeScript contract](../packages/workflows/src/clungcraft.ts). `goal` is the mission and `currentGoal` is the model's short subgoal or a label derived from the batch. `goalSource` distinguishes model, action and mission. `actions` describes the current batch with zero-based indices. `recent` holds up to twelve outcomes, newest first. Deduplicate by run ID, turn and index. `target` reports inventory progress. `world` and `inference` report vitals, position, token counts and model time. Watch `at` to detect stale data.

## Verification

Run `TEMPORAL_TEST_ADDRESS=127.0.0.1:7233 pnpm test` with a disposable Temporal service. The opt-in workflow test uses fixture activities on a random queue to check uncertain dispatch, pause, resume, stop, queries, turn limits and history rollover. The Clungcraft suite also runs the cross-process adapter against a test daemon and model. For a live smoke test, supply reachable logs and exposed stone, start with empty inventory and check that the pickaxe mission reports `status: completed` and `target.have >= 1`.

During development the live Qwen4-35B-A3B worker completed the prepared Java 1.21.11 pickaxe scenario in two decisions and nine commands. One run used 345 and 386 input tokens, with 673 and 454 ms of model time including preparation. The commands took most of the elapsed time. A shortened Normal difficulty night in a prepared shelter exercised the separate dawn condition. Survival from an arbitrary spawn, construction, mining progression and a Nether trip remain open gameplay tests.
