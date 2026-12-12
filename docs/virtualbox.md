# Replace the Clungus VM

VirtualBox runs on the Windows operator machine. The Clungus guest uses Flatcar Container Linux with a read-only OS image and a replaceable system disk. Clungus runs as a native Linux service, with a shell, writable projects and a systemd user manager. Its files and services can change between releases. A verified release archive on the host supplies the worker and gateway on every rebuild. [Flatcar immutability](https://www.flatcar.org/docs/latest/getting-started/learning-series/immutability-updates-rollbacks/) · [VirtualBox image and Ignition support](https://www.flatcar.org/docs/latest/deploy/virt-options/virtualbox/)

| Location | Contents | On root replacement |
| --- | --- | --- |
| Windows operator directory | Deployment profile, guest SSH key, VM/disk identifiers, pinned image and release digests, role environment files | The host script reads these to identify the old guest, verify inputs and commission its successor. Keep an operator backup. |
| Guest system disk | Flatcar, installed release, generated system service units and role environments | Recreate from the pinned appliance, release and provisioning code. |
| Persistent work VDI | PostgreSQL, Temporal's local SQLite store, command receipts, workspace, Clungus home and user services, persona, inference routing and the guest's Tailscale identity | Attach the same disk at `/var/lib/clungus`. The initializer verifies its UUID and filesystem before starting services. |
| External services, if configured | Existing PostgreSQL database or Temporal cluster and namespace | The new worker uses the same addresses, namespace and task queues. Keep the work VDI for the workspace and shell receipts even when both services live elsewhere. |

## One command per deployment

Run from the repo root in PowerShell 7.3 or newer.

```powershell
.\infra\vbox\Deploy.ps1 -Plan
.\infra\vbox\Deploy.ps1
```

The first line previews the deployment. The second provisions it. For a fresh system disk after a bad change, run:

```powershell
.\infra\vbox\Deploy.ps1 -Replace
```

Replacement fences the old VM, transfers the work disk, boots a freshly imported root headless and provisions it over SSH through a loopback-only NAT port. The host pins the expected data disk and filesystem UUID. The replacement starts the data services, reconnects the worker to both task queues, and starts the gateway when a Discord token is configured. It can resume an existing job even if its last worker process vanished. Earlier activity completions are in Temporal. The conversation cursor and pending Discord deliveries are in PostgreSQL. A shell claim whose outcome is unknown still requires reconciliation.

## Inputs to set once

The default private profile is `.clungus/vbox-deploy.json`. On another operator machine, use the [example deployment profile](../infra/vbox/example.json) and restore the files it references. Keep the Git revision of the host and guest provisioning scripts with that profile. A retained Linux release needs its archive and SHA-256. A new one can be packaged on a compatible Linux builder with `bash infra/incus/package-release.sh REVISION NEW_DIRECTORY`. The deploy script verifies the Flatcar appliance and runtime archive. Keep a copy of the exact release for executions pinned to its Temporal build ID.

- **Discord.** Supply the bot token and channel IDs in the gateway environment file. The worker needs the same channel allowlist. An empty token selects a worker-only guest. [Gateway example](../infra/vbox/gateway.env.example) · [Worker example](../infra/vbox/worker.env.example)
- **Tailnet.** First enrollment uses the optional auth key file in the profile or an interactive Tailscale login. Authorize the guest to reach the inference endpoints it will use. Its node identity persists across system disk replacement. Keep the auth key outside Git.
- **Inference.** The operator seeds a pool configuration at first setup. Atomically replace `/var/lib/clungus/config/inference.json` on the guest to change the endpoints eligible for the next turn. An in-flight turn finishes on its original backend. Temporal records the backend in each successful model activity result. The example sends both pools to `trashcan-ai`. [Pool configuration](../config/inference.example.json) · [Routing and API key setup](../packages/harness/README.md)
- **State services.** The single-machine profile runs PostgreSQL and a Temporal development server with persistent storage on the work VDI. With an external service, set `DATABASE_URL` or `TEMPORAL_ADDRESS` and `TEMPORAL_NAMESPACE` in both role files so the gateway and worker reconnect to the same state. Supplying addresses for an empty database or a new namespace starts a different installation.

## Restore boundaries

A root replacement keeps all committed state on the work VDI, including anything a self-modification wrote there. To roll back an agent-built app, select its previous Git revision or service definition. To roll back Clungus itself, select a retained worker release compatible with the workflow histories. Replacing an OS also cannot undo effects already applied to Discord, Cloudflare or another host.

For loss of the *work disk* or Windows host, keep an off-host backup of the stopped data disk, deployment identity, SSH key, profile, secrets and release archives. Coordinate backups with external databases when using those. Restore that set and inspect ambiguous sends or shell operations before allowing them to run. [Data-store recovery procedure](vm-recovery.md#capture-a-consistent-recovery-point)
