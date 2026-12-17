# Public Clungcraft viewer

Anyone can open [Watch Clungus](https://apps.clung.us/clungcraft/) without a Discord account. Publishing also lists the viewer on the public apps index.

**Treat the picture, suggestions, goals, plan, questions, answers, planner traces and action labels as public.** They can contain user text or coordinates. The HUD omits the structured player position, internal run ID, raw command fields and error details. The public viewer has no direct game, server console or dashboard controls. Discord Activity access remains separate.

## Death log

The Mission panel includes a Beat the game tracker with split times for observed inventory milestones, dimension entry and the dragon's confirmed server death. Temporal preserves the tracker across worker restarts. Every new observed player death clears the splits and starts a new clock. The first observation after installing the tracker starts a partial run.

The public Mission panel polls `GET api/watch/deaths` every 15 seconds while visible. It shows the running count and the latest 50 confirmed deaths, newest first. The header shows elapsed wall time since the latest death even when collapsed. It updates locally every second and resets when the next death arrives. Times are when the worker recorded each death, displayed in the viewer’s time zone. Turns belong to their respective missions. The history spans missions and world resets until the data directory is cleared. The public API returns only time, turn and a recognized cause or “unknown”.

The worker writes `deaths/log.json` atomically beside the voting data. The installer creates the directory. Install the matching worker unit in both the active and work-disk craft bundles and restart the worker after creating the directory so its systemd sandbox can write only that subdirectory. The game continues if logging is unavailable.

## Player inventory

The grid button toggles the overlay and remembers the preference on this device. The belt mirrors Java slots 36–44, including the selected slot, stack sizes and tool wear. The lower-left grid shows equipped armor and offhand, the backpack, the belt and any occupied crafting inputs or result. Hover or tap a cell to inspect its name. The viewer uses adapted [Pixel Perfection Legacy 25.4-75.1](https://modrinth.com/resourcepack/pixel-perfection-legacy/version/M282MZlX) textures by XSSheep and Nova Wostra. The pack is listed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). The original Pixel Perfection textures and the adapted icon set in `watch-icons.json` use [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/). Icons use the first animation frame, re-encoded PNGs and shaded isometric projections of block faces. Missing sprites use original fallback art or initials. The overlay follows the observation timing of the other game data. Native video PiP shows only the camera.

## Viewer ideas

The first suggestion or vote starts a one-minute round. A round already in progress keeps its original deadline across updates. Each viewer gets one proposal (up to 100 characters) and one vote that they can switch. Proposing an idea votes for it. A single proposal can win with one vote. Two or more proposals require at least two votes for the winner. Every round starts with a separate “Do nothing” option at zero votes. It does not count as a proposal. Ties, insufficient votes and a “Do nothing” win leave the current mission alone. There are up to eight ideas and 2,048 votes per round.

The browser stores a random ID locally. The server stores a per-round hash with each ballot, clears ballots and proposals at close, and keeps the latest winner for five minutes. Short rate limits also apply by browser and network where available. Anonymous voting cannot guarantee one vote per person.

The app saves rounds in `votes.sqlite` in its persistent data directory. It closes them even without a connected viewer. A win atomically replaces `steer.json` with a short suggestion, ID, vote count, proposal count and timestamps. The [worker unit](../../vbox/clungus-craft-worker.service) points `CLUNGCRAFT_STEER_FILE` there. Deploy a Clungcraft worker with viewer idea support and the matching unit before enabling voting. Keep the unit in the private craft bundle on the work disk for rebuilds.

The latest unexpired winner sets the active objective at the next safe batch boundary. Qwen chooses its steps. The five-minute limit applies to pickup. Once accepted, the objective survives replanning until the bot verifies the outcome, a newer vote wins or Discord steers the mission. Paused games stay paused. An explicit mission stop condition still applies.

The panel matches the winning round to the bot's own status. A queued result has no matching receipt yet. In progress means the planner has selected an active step. Replanning means the plan needs another attempt. Plan finished means the game's observations or action receipts verified the plan.

## Planner questions

Viewers can ask a public question in up to 100 characters. The browser sends a JSON object with a single `text` field to `POST /api/watch/questions` with the same origin and viewer ID checks as voting. The app accepts one question per minute across all viewers. A busy response includes a `Retry-After` header. A successful response acknowledges receipt only.

The app atomically replaces `question.json` beside `steer.json` with the newest question, its `askedAt` timestamp and a five-minute expiry. A newer question can replace one the planner has not picked up. Questions do not count as votes or set an objective. The public viewer reads planner updates via `GET /api/watch/planner`.

The public feed serves up to four answers and four full Qwen planner traces from the last 15 minutes. The worker atomically replaces `/run/clungus-craft/planner.json` in its own runtime directory. A worker restart clears the history. The feed projects the model’s reasoning text, checklist and timing separately from the camera and HUD. It does not publish prompts, transport headers or failed request bodies. Plan text can mention any mission, location or game facts in Qwen’s input.

## Build and publish

Start from the repository root with Node 22.19+ and pnpm. The VM needs the [apps platform and tunnel](../README.md#operating-the-vm) and a [running Clungcraft camera](../../vbox/guest.md#clungcraft-on-a-replacement-guest) on loopback port 8766.

```bash
pnpm install --frozen-lockfile
pnpm run build
node scripts/build-clungcraft-public.mjs
node --test infra/apps/clungcraft/*.test.mjs packages/runtime/test/{public-clungcraft-feed,clungcraft-watch}.test.mjs
```

Run the following from the same checkout for a first install or update. It uploads only the built viewer, feed and installer files. The installer enables the socket, checks the HUD through it, then runs `clungus-app publish clungcraft ./app`.

```bash
set -o pipefail
publish='
  set -eu
  cd "$HOME"
  stage=$(mktemp -d .clungcraft-public.XXXXXXXX)
  tar --no-same-owner -xzf - -C "$stage"
  bash "$stage/install.sh"
  rm -r -- "$stage"
'
COPYFILE_DISABLE=1 tar -C .clungus/clungcraft-public -czf - \
  app/{index.html,watch.css,watch.js,server.mjs,votes.mjs,start} feed.mjs install.sh \
  clungcraft-public.socket clungcraft-public.service |
ssh core@clungus "sudo -u clungus env HOME=/var/lib/clungus/home XDG_RUNTIME_DIR=/run/user/19050 bash -ec '$publish'"
```

## Verify and recover

Open the viewer in a signed-out browser and check that video advances and the HUD updates. The app health check alone can pass while Minecraft is offline. Check both live endpoints with the bot connected.

```bash
base=https://apps.clung.us/clungcraft/api/watch
curl -fsS "$base/state"
curl -fsS "$base/live/index.m3u8"
curl -fsS "$base/votes"
```

The POST endpoints are `api/watch/votes` and `api/watch/questions`. The read-only HUD, planner updates, HLS playlist and numbered video segments come through `/var/lib/clungus/apps/data/clungcraft/watch.sock`. The socket activates a user service that reads the camera locally. It opens no extra TCP port.

The work VDI holds the published release and route under `/var/lib/clungus/apps`, plus the feed and enabled user units under `/var/lib/clungus/home`. Rebuilding the guest with the same VDI restores the viewer when the user manager, apps platform and camera come back online. Repeat the checks above after replacement.

## Disable public viewing

```bash
ssh core@clungus 'sudo -u clungus env HOME=/var/lib/clungus/home XDG_RUNTIME_DIR=/run/user/19050 bash -se' <<'SH'
/opt/clungus/tools/clungus-app remove clungcraft
systemctl --user disable --now clungcraft-public.socket
systemctl --user stop clungcraft-public.service
SH
```

This removes the public route and stops the feed. It preserves release snapshots and app data, and leaves the game and Discord Activity running. Previously delivered video segments can remain cached for 15 seconds.

## Regenerating the item artwork

Normal builds use the committed icons and never fetch textures. For an art update, extract the [source archive](https://cdn.modrinth.com/data/6w3F4SEu/versions/M282MZlX/Pixel%20Perfection%20Legacy%2025.4-75.1.zip) into a temporary directory. The published SHA-512 is `cf21aef22ccd0516905ed5c7b2089d7a205b2359dd4ece8d7ecbe9dfdbe20345bdeafe245af34372cb9ddcf86a0dba06198f8afa7dd8dd3f1b30a4e92e54bdb2`. From a directory with minecraft-data 3.109.0 installed, generate the list of registry names with `node -e 'console.log(JSON.stringify(require("minecraft-data")("1.21.11").itemsArray.map(i=>i.name)))' > registry.json`. From the repository root run `node scripts/build-watch-icons.mjs /path/to/assets/minecraft/textures /path/to/registry.json` with Node 22 and ImageMagick 7.
