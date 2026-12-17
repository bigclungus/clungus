# Flatcar guest

## Clungcraft on a replacement guest

The Windows [Deploy.ps1](Deploy.ps1) stages [guest.sh](guest.sh) from this directory. Keep this version with the deployment profile to restore both dashboard and craft services. The separate craft runtime, private game files, camera image, world, Temporal database and operator settings live on the work VDI. Use the Clungcraft spectator checkout’s `infra/vbox/stage-craft.sh` and `install-craft.sh` for first installation only.

The craft worker uses `pool:auto:Qwen4-35B-A3B` across eligible backends. Preserve the exact model ID and an auto-capable craft runtime on the work disk.

Pause the mission before [replacing the guest root](../../docs/virtualbox.md#one-command-per-deployment). A full deployment with `/var/lib/clungus/private/craft/enabled` present validates the persistent bundle and recreates the camera account, services and role overrides. It requires local Temporal in namespace `default`, RelayPool and a main runtime compatible with the saved craft dependencies. Runtime-only promotion updates the main worker and gateway. The craft services use their own code on the VDI.

After replacement, run the following as the guest operator. The readiness probe checks Minecraft and the current Temporal pollers. A paused mission may have no video until the bot reconnects.

```sh
sudo bash /opt/clungus/tools/guest.sh craft-check
sudo systemctl status clungus-camera clungus-craft-worker clungus-craft-overlay
sudo -u clungus env CLUNGCRAFT_BOT=clungus /opt/clungus/current/bin/node \
  /var/lib/clungus/craft-runtime/dist/packages/runtime/src/clungcraft.js status
```

Use `resume` in place of `status` to release a paused mission. For recovery on the current root, `sudo bash /opt/clungus/tools/guest.sh craft` reapplies the saved bundle and restarts the camera stack, including the managed bot.

The operator can put [watch settings](../../apps/job-studio/README.md#optional-clungcraft-discord-activity) in `/var/lib/clungus/private/craft/gateway.env` and a separate `CLUNGCRAFT_CHAT_CHANNEL_IDS` list in `chat.env` there. Use root-owned files with mode 0600. For viewing set both `CLUNGCRAFT_WATCH_URL=http://127.0.0.1:8766` and `CLUNGCRAFT_WATCH_CHANNEL_IDS`. Keep Discord credentials and Activity enablement in the main gateway settings.

Use comma-separated exact channel IDs already allowed by `CLUNGUS_DISCORD_CHANNEL_IDS`. To add Clungcraft chat controls to one public thread of an enabled channel, include both IDs in `chat.env` as `CLUNGCRAFT_CHAT_CHANNEL_IDS=PARENT_ID,THREAD_ID`. The worker verifies the stored public parent on each use. The Activity list and sibling threads stay unchanged.

Run `guest.sh craft` to install the service files. After changing an existing list, restart the affected role with `sudo systemctl --job-mode=ignore-dependencies restart clungus-gateway.service` for watch or `clungus-worker.service` for chat. With console access enabled, restart both roles after a chat list change.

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

## Runtime layout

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
