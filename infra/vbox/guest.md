# Flatcar guest

The guest runs the packaged Linux Node release directly under systemd. A job’s shell can write to the VM workspace, install user services in its persistent home, run `systemctl --user`, and schedule workflows with the supplied `temporal` binary. Enabled services in the `clungus` account start again when its user manager starts on a replacement guest. Keep their binaries and absolute working paths on the working disk. The operating system image supplies the kernel, Docker, Bash and systemd.

| Location | Contents |
| --- | --- |
| `/opt/clungus/releases/<sha256>` on the guest root disk | Verified native Node release, compiled runtime and Linux dependencies |
| `/opt/clungus/tools` on the guest root disk | Temporal CLI and the executable bootstrap used by systemd |
| `/etc/clungus` on the guest root disk | Role environments and local connection defaults |
| `/var/lib/clungus` on the working VDI | PostgreSQL, Temporal SQLite, Tailscale identity, command receipts, workspace, persona, inference routes and the service account home |

## Provisioning

The host deployer stages `runtime.tar.gz`, `worker.env`, `gateway.env`, `guest.sh` and optionally `tailscale.authkey` and `inference.json` in `/home/core/clungus-stage`. Role environments come from operator-managed files outside the release. Supply an empty gateway environment for a worker-only VM. Environment files use unquoted, single-line `KEY=value` entries. Omit `DATABASE_URL` and `TEMPORAL_ADDRESS` from both files for local services. Set matching connection values in both files when using external services. Worker and gateway share the configured namespace and Discord channel allowlist.

The deployer invokes `sudo bash /home/core/clungus-stage/guest.sh initialize <filesystem-uuid> <archive-sha256>` on a new disk, or `reuse` on an existing disk. Initialization formats only the dedicated blank SATA device with serial `CLUNGUS-WORK`. Both paths accept a matching ext4 filesystem. The host must fence the previous VM before attaching the VDI. On the old guest, `sudo bash /opt/clungus/tools/guest.sh stop <filesystem-uuid>` stops application services, the user service manager and data containers, flushes disk writes and unmounts the filesystem. A busy mount fails the stop operation.

Provisioning extracts the Tailscale binaries from the pinned image and runs the daemon directly on Flatcar. On first boot it can enroll using a staged auth key. Otherwise the deploy command prints a browser login URL and waits up to five minutes. Subsequent boots read the node identity and Tailscale SSH keys from the working disk. Connect with `tailscale ssh core@clungus` from an authorized device. The tailnet SSH policy controls access to this operator account. The loopback OpenSSH connection remains available for recovery. systemd-resolved sends `*.ts.net` lookups to MagicDNS, with DHCP search domains disabled on the VBox uplink. [Tailscale SSH](https://tailscale.com/docs/features/tailscale-ssh)

The bootstrap verifies the packaged Node version, opens SQLite and initializes the native Temporal library before switching releases. Local services use digest-pinned Linux amd64 containers. PostgreSQL listens on guest loopback and uses a randomly generated password kept on the VDI. Temporal uses the CLI’s local development server with a persistent SQLite file and a loopback listener. This choice targets a single-VM installation.

Provisioning checks a PostgreSQL query, the default local Temporal namespace and Tailscale login. It waits for the current worker PID to poll both workflow and activity tasks on both queues, and for a configured gateway to log a successful Discord connection. Check `journalctl -u clungus-worker` or `journalctl -u clungus-gateway` in the guest if startup fails. A separate read-only probe reports model availability for active HTTPS tailnet endpoints. The worker stays online if inference is temporarily unavailable.

The initial inference routes come from staged `inference.json` or the release’s `config/inference.example.json`. Edit `/var/lib/clungus/config/inference.json` atomically as an operator to change routes. Provisioning and replacement preserve that file. Update worker or gateway credentials in their operator-managed inputs and redeploy. A normal bootstrap exit removes guest-staged copies of the credentials.

An optional RelayPool router listens at `http://127.0.0.1:11458/v1`. Store the verified Linux executable at `/var/lib/clungus/relaypool/bin/relaypool` and run `sudo /opt/clungus/tools/guest.sh relaypool` to configure its service. Enroll the device as `clungus-relay` with `RELAYPOOL_HOME=/var/lib/clungus/relaypool/state`, then start `clungus-relaypool.service`. The worker reads its local API key from the root-owned file `/var/lib/clungus/private/relaypool.env` on startup. The executable, enrollment and private resource definitions survive root replacement on the working disk. The inference profile requests `qwen4-35b-a3b` for chat and jobs through any eligible RelayPool backend advertising that model. [Inference profile](../../config/inference.relaypool.json) · [RelayPool enrollment and routing](https://github.com/jhead/relaypool/blob/v0.2.6/agent/README.md)

## Optional Clungcraft services

The camera, Temporal worker and overlay use the existing work VDI and local Temporal service. The MacBook Pro only supplies inference through the guest’s RelayPool router. Set up a dedicated pool containing the Mac’s model and leave `TEMPORAL_ADDRESS` unset in the main worker environment. See [Clungcraft operations](../../docs/clungcraft.md#flatcar-guest-services) for mission commands and service paths.

Provisioning opts in when `/var/lib/clungus/private/craft/enabled` exists. On a full deployment or replacement root, `guest.sh` checks the bundle before stopping the current stack, installs the three services and enables them under `clungus.target`. The regular `runtime` promotion leaves these services running. The craft runtime has its own compiled code and Linux dependencies on the VDI. Keep the main release’s Node binary compatible with them.

Stage the private files using [stage-craft.sh](stage-craft.sh) and [install-craft.sh](install-craft.sh). The persistent bundle belongs to root. Both `private` and `private/craft` use mode 0700. Supply regular files with mode 0600 and publish `enabled` last. The service definitions can also use mode 0644. Keep this bundle separate from the bot’s writable workspace.

| File in `/var/lib/clungus/private/craft` | Contents |
| --- | --- |
| `clungus-camera.service` | Trusted unit matching the selected camera filesystem |
| [`clungus-craft-worker.service`](clungus-craft-worker.service), [`clungus-craft-overlay.service`](clungus-craft-overlay.service) | Native guest services |
| `camera.tar.gz`, `camera.id` | Docker mode only. Gzipped Docker save of the Linux amd64 tag `clungcraft-camera:1.21.11` and its `docker image inspect --format '{{.Id}}'` value |
| `worker.env` | Optional overrides for the named pool, local router URL and exact model ID |
| `gateway.env` | Optional Discord Activity watch origin and channel allowlist |
| `chat.env` | Optional Discord channel allowlist for status, steering, pause and resume, with an optional console grant |
| `compact-swap` | Optional request for compressed swap on small guests |
| `guest.sh` | Installer’s copy of the service setup and readiness helpers |
| `enabled` | Opt-in marker for full provisioning |

### First installation

Use the Clungus checkout containing the craft worker. Build on a Mac or Linux machine with Git, Python 3, Node, pnpm, Bun and Docker Buildx. Start from the intended committed revisions of both projects. The staging script archives each checkout’s `HEAD` and copies the provisioning files from the working tree. Run the following from the Clungus root.

```bash
export CLUNGCRAFT_DIR="$HOME/dev/clungcraft"
pnpm install --frozen-lockfile
(cd "$CLUNGCRAFT_DIR" && bun install --frozen-lockfile)
bundle=$(mktemp -d "$HOME/clungcraft-transfer.XXXXXXXX")
bash infra/vbox/build-craft-root.sh "$bundle"
```

Place any [service settings](#service-settings) in `$bundle` before staging. The builder uses the local vanilla 1.21.11 installation, `$CLUNGCRAFT_DIR/data/minecraft_server.1.21.11.jar` and your previously accepted `data/eula.txt`. It checks the launcher data, downloads missing Linux native libraries and verifies the pinned Bun archive. If you have already run Clungcraft’s `camera/linux/prepare.py`, pass its verified output directory as the second argument to `stage-craft.sh`.

```bash
bash infra/vbox/stage-craft.sh "$bundle"
(cd "$bundle" && shasum -a 256 -c SHA256SUMS)
```

Transfer the resulting files and `SHA256SUMS` privately to a new directory owned by `core` with mode 0700. Use the work VDI for staging if the root disk is small. The guest needs package registry access for the Linux dependencies, a Clungus release with Node and pnpm, and an enrolled RelayPool service. As `core` in the transfer directory, run

```sh
bash install-craft.sh
```

For a small VM, set `CLUNGCRAFT_ZRAM=1` on that command to persist the `compact-swap` marker. On guests below 5 GiB with zram-generator and no active swap, provisioning can enable a compressed swap device capped at 1536 MiB. The installer checks the transfer, smoke-tests the renderer, installs the bundles on the work VDI and runs the readiness probe. It refuses to overwrite an existing installation.

### Camera storage

The [image builder](build-craft-root.sh) packages the Linux amd64 camera filesystem as read-only SquashFS. The [image unit](clungus-camera-image.service) runs compact mode at 640 × 360 and 8 fps. It mounts the private game files and writable world from the VDI. The installer copies `camera/watch.py` and `agents/local/overlay.html` into `/var/lib/clungus/camera/` as read-only overrides for the image. For Docker mode, skip the image builder and optionally put a gzipped `docker save` of the tagged image in `$bundle/camera.tar.gz` before staging. Without either image the installer builds inside the guest. An existing extracted root directory also works with a matching custom unit.

The guest checks these layouts in order. Keep the parent `/var/lib/clungus/camera` owned by root and writable only by root. Supply the corresponding service setting in `[Service]` exactly once.

| Priority | Camera storage | Required service setting |
| --- | --- | --- |
| 1 | `camera/rootfs.squashfs` as a regular SquashFS file owned by root:root with mode 0600 | `RootImage=/var/lib/clungus/camera/rootfs.squashfs` |
| 2 | `camera/rootfs/` owned by root with mode 0755, containing executable `bin/bash` and `opt/clungcraft/camera/watch.py` | `RootDirectory=/var/lib/clungus/camera/rootfs` |
| 3 | Saved image and ID in the private bundle | Docker camera unit with neither filesystem directive |

The guest rejects a malformed filesystem, symlink or mismatched unit before starting the camera. In Docker mode it reloads the archive only when the local image ID differs. Keep the game assets, server jar and writable `camera/state` outside the exported filesystem so that replacing the camera preserves the world.

### Service settings

Each override file uses one unquoted assignment per line. The worker accepts only these three settings. The defaults are shown below.

```dotenv
CLUNGCRAFT_RELAY_POOL=clungcraft
CLUNGCRAFT_RELAY_URL=http://127.0.0.1:11458/v1
CLUNGCRAFT_MODEL=Qwen4-35B-A3B
```

The local router key stays in `/var/lib/clungus/private/relaypool.env`. The camera, overlay and watch gateway never load it. Leave out the craft `gateway.env` for local viewing. To enable watch, supply both lines below with the intended Discord channel IDs, separated by commas. Keep the Discord credentials and Activity enablement in the ordinary gateway environment. The active gateway release must include the watch feature.

```dotenv
CLUNGCRAFT_WATCH_URL=http://127.0.0.1:8766
CLUNGCRAFT_WATCH_CHANNEL_IDS=123456789012345678
```

To allow direct game requests in an approved Discord channel, put the following line in `chat.env`. Use a main worker release supporting Clungcraft chat and set its `CLUNGUS_DISCORD_CHANNEL_IDS` to include the exact channel. Viewing and controlling the game have independent allowlists.

```dotenv
CLUNGCRAFT_CHAT_CHANNEL_IDS=123456789012345678
```

### Optional Minecraft console for chat

Clungus can run arbitrary Minecraft server commands for the admitted chat rooms, including commands that change or destroy the world. Enable this only for trusted rooms. Use the updated `camera/watch.py`, SquashFS camera service and a main runtime with console support in both the chat worker and gateway.

Add `CLUNGCRAFT_CONSOLE_ENABLED=true` alongside the existing channel list in the root-owned, mode 0600 file `/var/lib/clungus/private/craft/chat.env`. Include the parent ID when admitting a public thread.

```dotenv
CLUNGCRAFT_CHAT_CHANNEL_IDS=123456789012345678
CLUNGCRAFT_CONSOLE_ENABLED=true
```

The gateway loads this same list for the `clungus-discord` activity. The gateway and camera share the Unix socket `/run/clungcraft-console/server.sock` through group 19055. Neither worker service gets this group. Watch settings in the craft `gateway.env` remain optional and independent.

To disable console access, remove the flag. After changing the flag or the enabled room list, reapply `guest.sh craft` and restart both roles with `sudo systemctl --job-mode=ignore-dependencies restart clungus-worker.service clungus-gateway.service`. A full guest deployment restores these settings from the work disk.

A read-only test is to ask Clungus to run `time query daytime`. For player-relative commands, use `execute as Clungus at @s run ...`. Commands and replies can appear in chat, workflow history and server logs. Check the world before repeating a request with an uncertain result.

### Replace the guest root

Pause the mission and confirm the paused state. On Windows use the host checkout whose `infra/vbox/guest.sh` supports Clungcraft and the active dashboard. [Deploy.ps1](Deploy.ps1) stages its sibling `guest.sh` on every full deployment. Keep that script and the pinned gateway and worker archive with the deployment profile. Follow the [root replacement procedure](../../docs/virtualbox.md#one-command-per-deployment) with the existing work VDI.

The replacement checks `private/craft/enabled`, restores UID and GID 19054, installs the three saved units and any channel overrides, then starts `clungus.target`. It waits for Minecraft and the current Temporal worker’s activity and workflow pollers. Check `sudo bash /opt/clungus/tools/guest.sh craft-check` on the guest, then confirm the mission and resume it. A previously active mission can continue automatically once the worker starts. Recovery of a lost VDI requires a [backup of the stopped work disk](../../docs/vm-recovery.md#capture-a-consistent-recovery-point).

### Apply and verify

On a running VM, the installer can invoke the staged `guest.sh` directly. To reapply the bundle manually, pause any active mission and run the following from a directory containing the current trusted `guest.sh`. This restarts the camera stack and disconnects the bot. It leaves the main worker and gateway running.

```sh
sudo bash ./guest.sh craft
sudo systemctl status clungus-camera clungus-craft-worker clungus-craft-overlay
sudo journalctl -n 60 -u clungus-camera -u clungus-craft-worker -u clungus-craft-overlay
```

After applying the bundle, restart the affected role for a changed channel list. Use `sudo systemctl --job-mode=ignore-dependencies restart clungus-gateway.service` for watch and `sudo systemctl --job-mode=ignore-dependencies restart clungus-worker.service` for chat. With console access enabled, restart both roles after a chat list change. A full deploy loads both on startup. Test the feed after [starting a mission](../../docs/clungcraft.md#operate-the-guest-mission). The overlay waits for a workflow before opening its listener.

To opt out on this guest and future rebuilds, stop the mission first. Disable the services, retire the marker and remove the drop-ins. Clear any duplicate watch or chat settings in the main role environments, then restart the affected roles as above.

```sh
sudo systemctl disable --now clungus-craft-overlay.service clungus-craft-worker.service clungus-camera.service
sudo mv /var/lib/clungus/private/craft/enabled /var/lib/clungus/private/craft/disabled
sudo rm -f /etc/systemd/system/clungus-gateway.service.d/clungcraft.conf
sudo rm -f /etc/systemd/system/clungus-worker.service.d/clungcraft.conf
sudo rm -f /etc/systemd/system/clungus-camera.service.d/console.conf
sudo systemctl daemon-reload
```

From a development checkout, `bash infra/vbox/guest-craft.test.sh` checks filesystem selection, permissions and service configuration using temporary VDI fixtures, a mock Docker image cache and simulated systemd.
