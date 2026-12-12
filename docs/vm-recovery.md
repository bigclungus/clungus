# Incus recovery and off-host backups

Use the [VirtualBox deployment guide](virtualbox.md) for the Windows host. This guide covers the alternative Incus host and the backup procedure when the persistent stores themselves have been lost.

Clungus can own its Linux guest and replace its own services. Keep the Incus client certificate, backup keys, release archives and a working operator CLI on a separate operator machine. A dead guest, broken Discord gateway or bad model update then leaves a recovery path through the hypervisor. The original crash alert called a webhook on the same VM, and the task backup staged a live SQLite file into Git. Those dependencies mattered precisely when the guest or its storage was unhealthy. [Old crash notifier](https://github.com/BigClungus/scripts/blob/HEAD/service-crash-alert.sh) · [Old task backup](https://github.com/BigClungus/clungus/blob/8c7f03f9725de17d2f94b077cf935b4e8b0a2049/temporal-workflows/activities/tasks_backup_act.py)

Solène Rapenne rebuilds guest roots from Git and cloud-init, keeps data on separate volumes, and combines quick local snapshots with encrypted off-machine backups. Her CI runner gets a VM because it executes arbitrary code. Use the same guest boundary for Clungus. IncusOS is an optional physical host with an authenticated management API and A/B OS updates. The guest is an ordinary Linux system with Bash and systemd. An existing Linux Incus server can run the same guest. [Solène’s deployment](https://dataswamp.org/~solene/2026-10-15-selfhosting-infrastructure-incus-os.html) · [IncusOS](https://linuxcontainers.org/incus-os/docs/main/)

## Keep a bootable release off the guest

On a trusted Linux builder matching the guest architecture and distribution, use the project’s Node and pnpm versions. From this repo run:

```bash
revision=$(git rev-parse HEAD)
release="$PWD/../clungus-release-$revision"
bash infra/incus/package-release.sh "$revision" "$release"
(cd "$release" && sha256sum -c SHA256SUMS)
```

The packager builds an exact Git commit with the frozen lockfile, checks dependency links for portability, and includes Node, compiled application code and Linux dependencies. Build against the same Linux distribution, architecture and libc ABI as the guest so Temporal’s native bindings will load. The build checks the exact versions in `.node-version` and `package.json`. Copy the directory and its trusted checksum manifest to operator-controlled storage. Record the revision and release digest there, along with the exact guest image fingerprint, CPU architecture and expanded Incus profile. Retain every build still serving pinned Temporal executions. The working Git mirror and any uncommitted job workspaces need their own backups. [Worker release controls](../packages/operator/)

Cache a systemd-based Ubuntu or Debian **cloud VM** image from the Incus image server. Record its full fingerprint and export its files off-machine with `incus image export "home:$image" "$image_backup" --vm`. The examples use a configured Incus remote called `home`. On a new host, import the retained image files, restore the equivalent storage/network profile and verify the fingerprint. The guest needs an installed Incus agent for file transfer and cloud-init. [Image export](https://linuxcontainers.org/incus/docs/main/howto/images_manage/) · [Image import](https://linuxcontainers.org/incus/docs/main/howto/images_copy/) · [Incus cloud images](https://linuxcontainers.org/incus/docs/main/cloud-init/)

## Start an empty replacement

Use a fresh instance name. Set `image` to the retained fingerprint and `profile` to the operator’s profile providing a root disk and private network. Run in Bash on the operator machine with the verified release directory above:

```bash
guest=home:clungus-replacement
incus init "home:$image" "$guest" --vm --profile "$profile" \
  --config limits.cpu=2 --config limits.memory=4GiB \
  --config "cloud-init.user-data=$(cat "$release/cloud-init.yaml")"
incus config device add "$guest" clungus-data disk pool="$pool" source=clungus-data
incus start "$guest"
incus exec "$guest" -- cloud-init status --wait
incus file push "$release/runtime.tar.gz" "$guest/root/runtime.tar.gz"
incus exec "$guest" -- tar --no-same-owner -xzf /root/runtime.tar.gz -C /opt/clungus
incus exec "$guest" -- /opt/clungus/bin/node --version
incus exec "$guest" -- cat /opt/clungus/REVISION
```

Set `pool` to the Incus pool holding the custom **block** volume `clungus-data`. For a root replacement, stop the old guest and detach its disk device before attaching the surviving volume. For host loss, first import the off-machine volume backup with `incus storage volume import "home:$pool" clungus-data.tar.gz clungus-data`. For a first install, create an empty volume with `incus storage volume create "home:$pool" clungus-data --type=block size=20GiB` before attaching it. [Custom volumes](https://linuxcontainers.org/incus/docs/main/howto/storage_volumes/) · [Volume import](https://linuxcontainers.org/incus/docs/main/howto/storage_backup_volume/)

The guest mounts the volume at `/var/lib/clungus` by its ext4 label. **First install on a newly created blank volume only:** inspect `incus exec "$guest" -- lsblk -p -o NAME,SERIAL,SIZE,TYPE,FSTYPE,MOUNTPOINTS`, identify the dedicated empty data disk, set `new_data_disk` to its actual guest device path, then run `incus exec "$guest" -- mkfs.ext4 -L clungus-data "$new_data_disk"` and `incus exec "$guest" -- mount /var/lib/clungus`. A restored volume already contains this filesystem and mounts on boot. The service units require that mount.

```bash
incus exec "$guest" -- findmnt --mountpoint /var/lib/clungus
incus exec "$guest" -- install -d -m 0700 -o clungus -g clungus \
  /var/lib/clungus/state /var/lib/clungus/workspace
```

Set `CLUNGUS_STATE_DIR=/var/lib/clungus/state` and `CLUNGUS_WORKSPACE=/var/lib/clungus/workspace` in the worker environment. A replacement guest uses the same service UID (19050). Verify its access to the recovered files before starting the units. Export the volume while the old guest is stopped with `incus storage volume export "home:$pool" clungus-data clungus-data.tar.gz`. [Volume backup](https://linuxcontainers.org/incus/docs/main/howto/storage_backup_volume/)

If the agent is still booting or rebooting for first-boot cloud-init, wait for it and repeat the status check. The CPU and memory values are starting sizes for the gateway and workers. Qwen runs separately. The cloud-init file creates a service account and two disabled systemd service instances from one template. Restore separate `/etc/clungus/worker.env` and `/etc/clungus/gateway.env` files from your secret store as root, mode 0600. Set `CLUNGUS_MODEL_BASE_URL` to a private endpoint the guest can reach on the WSL inference host. Inside the guest, localhost resolves to the guest. Supply the Discord token only to the gateway. [Instance creation](https://linuxcontainers.org/incus/docs/main/howto/instances_create/) · [Runtime configuration](../README.md)

## Capture a consistent recovery point

Prefer keeping PostgreSQL and Temporal on surviving storage outside the rebuildable guest. For a complete host-loss backup, fence external effects using `pnpm operator pause global` from rescue, stop the gateway and workers, and wait for in-flight external actions to finish or record them as uncertain. The hold gates future dispatch and a stopped gateway also stops intake. Record the last observed Discord message ID per room and thread before taking the backup.

| Retain off-machine | Capture and restore as one recovery set |
| --- | --- |
| PostgreSQL | Dump the complete Clungus database, including controls, routes, event cursors, jobs, leases, delivered Discord message IDs and pending sends. For this repo’s local Compose stack, `docker compose exec -T postgres pg_dump -U clungus -d clungus -Fc > clungus.dump`. Use a Bash shell for binary redirection. Restore into a fresh database with `docker compose exec -T postgres pg_restore -U clungus -d clungus --no-owner --exit-on-error < clungus.dump`. |
| Temporal | Preserve the matching namespace, persistence and visibility stores, including workflow histories, schedules and build routing. Use your Temporal deployment’s database backup procedure. For the local Compose dev server, stop its container and copy `/home/temporal` including SQLite side files with `docker compose cp temporal:/home/temporal/. ./temporal-backup`. On a fresh stopped dev container created with `docker compose create temporal`, copy the directory contents back to `temporal:/home/temporal/` and restore write access for its UID 1000 before starting. |
| Worker data and apps | Preserve the complete `CLUNGUS_STATE_DIR` including `commands.sqlite` and any journal files, `CLUNGUS_WORKSPACE`, unpushed changes, app units and each app’s own state. Stop writers or use the data store’s backup protocol. Restore the paths and ownership expected by the worker and deployed apps. Workers claiming jobs must share the same ledger. |
| Remaining dependencies | Keep the gateway and worker environment files, shared character configuration, encrypted app credentials and independent backup keys. Record privately routed endpoints and the served Qwen model/configuration. Archive large model weights or retain an independent copy if offline recovery must survive losing the WSL machine too. |

Give each set a single ID, capture time, checksums and deployment/build IDs. Keep a copy outside the physical host under operator control. Incus snapshots on the same disk help with fast local rollback. A host configuration backup can contain encryption keys and covers a different scope from application data. Separately export any custom volume that is not included in its instance backup. [IncusOS backup scope](https://linuxcontainers.org/incus-os/docs/main/reference/system/backup/) · [Incus instance exports](https://linuxcontainers.org/incus/docs/main/howto/instances_backup/)

## Resume once

1. Fence the old guest using Incus before giving the replacement live credentials or allowing workers onto the production queues. A repaired old instance could otherwise reconnect to Discord and issue effects alongside its replacement.
2. Reconnect to surviving state, or restore **all** members of the chosen recovery set. Apply `pnpm operator pause global` from rescue against the restored database before bringing workers or the gateway back. Ensure the operator can read `pnpm operator status global` and the expected Temporal namespace. Check `/v1/models` from the guest. Supply the previous worker build IDs required by open workflows.
3. Inspect pending, leased and parked sends in PostgreSQL against the original Discord room or thread. A send might have succeeded after the backup watermark even if its stored row says pending. Check actual bot messages, timestamps, content and known Discord IDs. Keep ambiguous sends held until the operator resolves the delivery ledger. Discord nonce deduplication is time-limited. Also reconcile messages received during the outage by Discord message ID, and shell receipts against the actual target services/files. The runtime currently has no automated point-in-time Discord or external-effect reconciliation.
4. Restore app services and validate them with their own health checks. Start the two Clungus units with `incus exec "$guest" -- systemctl enable --now clungus@worker.service clungus@gateway.service`. Check both units' journals and Temporal pollers. Release the global hold with `pnpm operator resume global` after verification. A stale backup that cannot establish whether an action happened requires operator reconciliation before resuming that work.
