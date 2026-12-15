# Public Clungcraft viewer

Anyone can open [Watch Clungus](https://apps.clung.us/clungcraft/) without a Discord account. Publishing also lists the viewer on the public apps index.

**Treat the picture, goals, objective, plan and action labels as public.** They can contain user text or coordinates. The HUD omits the structured player position, internal run ID, raw command fields and error details. The viewer exposes no steering, server console or dashboard controls. Discord Activity access remains separate.

## Build and publish

Start from the repository root with Node 22.19+ and pnpm. The VM needs the [apps platform and tunnel](../README.md#operating-the-vm) and a [running Clungcraft camera](../../vbox/guest.md#clungcraft-on-a-replacement-guest) on loopback port 8766.

```bash
pnpm install --frozen-lockfile
pnpm run build
node scripts/build-clungcraft-public.mjs
node --test infra/apps/clungcraft/server.test.mjs packages/runtime/test/{public-clungcraft-feed,clungcraft-watch}.test.mjs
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
  app/{index.html,watch.css,watch.js,server.mjs,start} feed.mjs install.sh \
  clungcraft-public.socket clungcraft-public.service |
ssh core@clungus "sudo -u clungus env HOME=/var/lib/clungus/home XDG_RUNTIME_DIR=/run/user/19050 bash -ec '$publish'"
```

## Verify and recover

Open the viewer in a signed-out browser and check that video advances and the HUD updates. The app health check alone can pass while Minecraft is offline. Check both live endpoints with the bot connected.

```bash
base=https://apps.clung.us/clungcraft/api/watch
curl -fsS "$base/state"
curl -fsS "$base/live/index.m3u8"
```

The app accepts only GET and HEAD. It reads the projected HUD, HLS playlist and numbered video segments through `/var/lib/clungus/apps/data/clungcraft/watch.sock`. The socket activates a user service that reads the camera locally. It opens no extra TCP port.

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
