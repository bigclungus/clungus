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

An optional RelayPool router listens at `http://127.0.0.1:11458/v1`. Store the verified Linux executable at `/var/lib/clungus/relaypool/bin/relaypool` and run `sudo /opt/clungus/tools/guest.sh relaypool` to configure its service. Enroll the device as `clungus-relay` with `RELAYPOOL_HOME=/var/lib/clungus/relaypool/state`, then start `clungus-relaypool.service`. The worker reads its local API key from the root-owned file `/var/lib/clungus/private/relaypool.env` on startup. The executable, enrollment and private resource definitions survive root replacement on the working disk. The RelayPool inference profile selects the router’s `auto` pool for chat and jobs. [Inference profile](../../config/inference.relaypool.json) · [RelayPool enrollment and routing](https://github.com/jhead/relaypool/blob/v0.2.6/agent/README.md)
