# Run Clungcraft on Temporal

Use this worker for one Minecraft bot. It runs independently of Discord, PostgreSQL, and the regular chat and job workers. The Clungus inference scheduler admits each decision on a dedicated local llama.cpp or RelayPool slot. The Clungcraft adapter supplies the same prompt packing, memory and validated bot controls as its standalone runner.

## Watch a local mission

The `craft:live` launcher starts a dedicated Temporal development service, private Minecraft world, real Java spectator, worker and HTML video player. Install the matching Clungcraft checkout and follow its `camera/README.md` for prerequisites. The camera uses your installed Java Edition 1.21.11 files, a JDK 21, Python 3 and FFmpeg with libx264. Have Qwen available locally. In Clungus, run

```sh
pnpm install --frozen-lockfile
pnpm build
CLUNGCRAFT_DIR="$HOME/dev/clungcraft" pnpm craft:live up --goal "Explore the landscape and gather wood." --turns 16
```

Open [the live player](http://127.0.0.1:8766/). Allow time for world generation, the first bot connection and the video buffer. In another terminal use `pnpm craft:live status`, `pause`, `resume` or `stop`. Start another mission with `pnpm craft:live start --goal "..."`. Ctrl+C in the launcher saves the world and closes the stack. Run `pnpm craft:live up` to reopen it. Use `resume` for a paused workflow.

The local workflow is `clungcraft-localpov` on Temporal port 17233. The launcher uses Minecraft port 25483, overlay port 18765, video port 8766 and a separate bot socket. World, history and profile live under `$CLUNGCRAFT_DIR/.clungcraft-agent/live` by default. Choose a fresh `CLUNGCRAFT_LIVE_DIR` for an isolated run. Set `CLUNGCRAFT_SEED` before first launch to choose a seed and `CLUNGCRAFT_CONTEXT` to change the 1024-token budget. Use [Watch Clungcraft](../apps/job-studio/README.md#watch-clungcraft) for Discord. For a persistent guest, use the [Flatcar services](#flatcar-guest-services) instead of the development launcher.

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

## Use the MacBook Pro through RelayPool

Keep the game server, camera, overlay, bot and Temporal worker on the guest. The laptop only serves Qwen through [RelayPool](https://github.com/jhead/relaypool/blob/main/agent/README.md). Configure a named pool such as `clungcraft` on the guest containing only the MacBook Pro's shared llama.cpp resource. Check the exact case-sensitive model ID advertised by that resource. Both routers need support for `reasoning_effort` (v0.2.11 or newer). Use a Clungcraft adapter that exports `supportsRelayPool`.

The [VirtualBox guest](../infra/vbox/guest.md) uses `clungus-relaypool.service` on `127.0.0.1:11458`. With `RELAYPOOL_API_KEY` in the worker environment, run the following command from a checkout. The environment variable `CLUNGCRAFT_RELAY_POOL` also selects a named pool.

```sh
pnpm craft worker --host 127.0.0.1 --username Clungus --relay-pool clungcraft --model Qwen4-35B-A3B --context 1024
```

The worker requests `pool:clungcraft:Qwen4-35B-A3B` from `http://127.0.0.1:11458/v1`. Use `CLUNGCRAFT_RELAY_URL` or an explicit `--url` for a different local router. Relay mode ignores `CLUNGCRAFT_URL`, hosted inference pools and chat model overrides. If the Mac is unavailable, transient failures back off and the mission retains its checkpoint. A configuration error such as a rejected bearer needs operator attention. Keep the router key out of CLI arguments and mission inputs.

Shared routes use one standard Chat Completions request per decision. They lack tokenizer endpoints and reject custom grammar and template fields. The adapter budgets UTF-8 bytes plus a template allowance and reserves 96 output tokens. Qwen4 receives a newline assistant prefill so llama.cpp starts after the thinking block. The worker rejects truncated replies, invalid commands and over-budget responses before dispatch. A direct local test of this wire format used 227 prompt tokens and two output tokens to select the starter pickaxe batch. Verify again with the deployed model and router when changing the model template.

## Flatcar guest services

Use the [craft worker](../infra/vbox/clungus-craft-worker.service) and [overlay](../infra/vbox/clungus-craft-overlay.service) alongside `clungus-camera.service` from the Clungcraft checkout. The examples assume the guest's local Temporal at `127.0.0.1:7233` in namespace `default`. Deploy a Clungus release containing the craft CLI and worker workflow. Follow Clungcraft's `camera/linux/README.md` to install the camera container and its private server on the same guest. Provision the dedicated RelayPool pool described above before starting a mission.

| Guest path | Purpose |
| --- | --- |
| `/opt/clungus/current` | Packaged Node executable, compiled Clungus and Linux dependencies |
| `/var/lib/clungus/clungcraft` | Private Clungcraft source checkout with Linux dependencies |
| `/var/lib/clungus/tools/bin/bun` | Linux amd64 Bun for the managed Mineflayer daemon |
| `/var/lib/clungus/private/relaypool.env` | Root-owned guest file containing only `RELAYPOOL_API_KEY`. Only the craft worker needs this file for the camera stack. |
| `/var/lib/clungus/temporal` and `/var/lib/clungus/camera/state` | Persistent mission history and private Minecraft world on the work VDI |
| `/run/clungus-craft/bot.sock` | Ephemeral Unix socket owned by the worker's service account |

### Stage the Linux files

Use a Linux amd64 builder with a verified [Bun release](https://github.com/oven-sh/bun/releases) (tested CLI version 1.3.5). Choose a compatible Linux x64 build for the guest CPU, such as the baseline build when VirtualBox hides AVX2. From a trusted Clungcraft revision, stage its tracked files and install its locked dependencies. The camera handles rendering, so this setup skips the optional native screenshot build.

```sh
stage=$(mktemp -d)
mkdir "$stage/clungcraft"
git archive HEAD | tar -x -C "$stage/clungcraft"
(
  cd "$stage/clungcraft"
  bun install --frozen-lockfile --ignore-scripts
  bun run check
)
install -m 0755 "$(command -v bun)" "$stage/bun"
tar -C "$stage" -czf "$stage/clungcraft-linux.tar.gz" bun clungcraft
```

Transfer this private archive and both `clungus-craft-*.service` files from Clungus to the guest. On first installation, run the following in that staging directory. The guest uses its existing `clungus` user and its release's Node. No global package manager installation is needed. For upgrades, first stop both supplemental services and replace the entire staged checkout to avoid mixing revisions.

```sh
set -e
root=/var/lib/clungus
findmnt --mountpoint "$root"
test -f /opt/clungus/current/dist/packages/runtime/src/clungcraft.js
test ! -e "$root/clungcraft"
stage=$(mktemp -d)
tar -xzf clungcraft-linux.tar.gz -C "$stage"
sudo install -d -m 0755 "$root/tools/bin"
sudo install -m 0755 "$stage/bun" "$root/tools/bin/bun"
sudo cp -R "$stage/clungcraft" "$root/clungcraft"
sudo chown -R root:clungus "$root/clungcraft"
sudo chmod -R u=rwX,g=rX,o= "$root/clungcraft"
sudo -u clungus "$root/tools/bin/bun" --version
sudo install -m 0644 clungus-craft-worker.service clungus-craft-overlay.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemd-analyze verify clungus-craft-worker.service clungus-craft-overlay.service
sudo systemctl enable --now clungus-craft-worker.service clungus-craft-overlay.service
```

The worker connects `Clungus` on demand to `127.0.0.1:25565`. It reads only the router's dedicated environment file and clears the bearer from the child environment before spawning Bun. Keep the general gateway and worker environment files out of these services. The overlay waits for a mission, then serves its state on loopback port 8765. The Linux camera consumes that feed and serves the composite on loopback port 8766. Configure the authenticated Activity gateway to use that local origin.

### Operate the guest mission

The example queue and workflow ID are both `clungcraft-clungus`. Define this shell function in the guest operator session to target that workflow.

```sh
craft_mission() {
  sudo -u clungus env CLUNGCRAFT_BOT=clungus TEMPORAL_ADDRESS=127.0.0.1:7233 TEMPORAL_NAMESPACE=default \
    /opt/clungus/current/bin/node /opt/clungus/current/dist/packages/runtime/src/clungcraft.js "$@"
}
craft_mission start --goal "Make a stone pickaxe from scratch." --until stone_pickaxe=1
craft_mission status
curl --fail http://127.0.0.1:8765/state
curl --fail http://127.0.0.1:8766/live/index.m3u8
sudo journalctl -u clungus-craft-worker -u clungus-craft-overlay -u clungus-camera -n 60
```

Use `craft_mission pause`, `craft_mission resume` or `craft_mission stop` at a mission boundary. Wait for `craft_mission status` to confirm the pause or stop before maintenance. To take the entire spectator stack down and bring it back, run

```sh
sudo systemctl stop clungus-craft-overlay.service clungus-craft-worker.service clungus-camera.service
sudo systemctl start clungus-camera.service clungus-craft-worker.service clungus-craft-overlay.service
```

Stopping the worker also stops the managed daemon, which breaks a continuous survival attempt. Paused missions retain their checkpoint. Restart these supplemental units after switching the native release. The units follow `clungus.target` on shutdown. After a root replacement reinstall the three unit files and camera image, then re-enable the services. The checkout, Bun binary, game data and Temporal history remain on the work VDI.

## Workflow and overlay contract

`ClungcraftWorkflow` owns the mission, turn budget, timers and bounded memory. It schedules `craftObserve`, `craftPlan` and `craftExecute` activities. The final batch observation usually supplies the next frame. A stale frame is refreshed, a batch over 30 seconds from its observation is discarded, and a changed daemon rejects an old session. Execution gets one attempt. Lost acknowledgements leave the action outcome unknown and force a fresh observation before replanning. This does not guarantee exactly-once effects. Check the world before repeating a placement or craft.

Every 64 cycles, or sooner on a Temporal history warning, Continue-As-New carries the mission, condensed memory, latest snapshot and remaining turn allowance into a fresh run. The overlay run ID stays stable across that chain. Restart workers with the same bot name, socket and connection. The standalone JSON checkpoint is independent.

Use the `craftStatus` query for a complete snapshot or `craftUpdates(runId, seq)` for the latest changes, retained for up to 24 snapshots in the current workflow run. The overlay polls this query every 250 ms. Its loopback HTTP server exposes `GET /state` as JSON and `GET /events` as Server-Sent Events, with one full snapshot on connection and on each update. Subscribers can resume from the latest state. Use Temporal history for a full audit.

See [the TypeScript contract](../packages/workflows/src/clungcraft.ts). `goal` is the mission and `currentGoal` is the model's short subgoal or a label derived from the batch. `goalSource` distinguishes model, action and mission. `actions` describes the current batch with zero-based indices. `recent` holds up to twelve outcomes, newest first. Deduplicate by run ID, turn and index. `target` reports inventory progress. `world` and `inference` report vitals, position, token counts and model time. Watch `at` to detect stale data.

## Verification

Run `TEMPORAL_TEST_ADDRESS=127.0.0.1:7233 pnpm test` with a disposable Temporal service. The opt-in workflow test uses fixture activities on a random queue to check uncertain dispatch, pause, resume, stop, queries, turn limits and history rollover. The Clungcraft suite also runs the cross-process adapter against a test daemon and model. For a live smoke test, supply reachable logs and exposed stone, start with empty inventory and check that the pickaxe mission reports `status: completed` and `target.have >= 1`.

During development the live Qwen4-35B-A3B worker completed the prepared Java 1.21.11 pickaxe scenario in two decisions and nine commands. One run used 345 and 386 input tokens, with 673 and 454 ms of model time including preparation. The commands took most of the elapsed time. A shortened Normal difficulty night in a prepared shelter exercised the separate dawn condition. Survival from an arbitrary spawn, construction, mining progression and a Nether trip remain open gameplay tests.
