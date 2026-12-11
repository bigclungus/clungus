# Running commands and services

The job worker runs shell commands on the operator’s VM. Set `CLUNGUS_ENABLE_SHELL=true`, `CLUNGUS_WORKSPACE` to an existing directory, and `CLUNGUS_STATE_DIR` to a persistent directory private to the worker account. Every worker consuming `clungus-jobs` must use the same command ledger. For this implementation, run those workers on one VM with local disk.

Commands start in the workspace or in a requested subdirectory. Linux uses Bash and Windows uses PowerShell 7. The process receives host paths, locale, home and temporary directory settings. Discord, provider and database environment variables stay in the worker. The shell has the OS account’s filesystem and process privileges, including access to credentials readable by that account. A working directory sets the starting location only.

The combined output tail follows Pi’s Bash tool. Clungus implements its own executor so a Temporal activity can claim a shell operation before launching it. [Pi Rust Bash source](https://github.com/jhead/pi-rs/blob/0a548a61ea2ed3e8fcbb90cd2cfbea4d7909d7f0/crates/pi-tools/src/tools/bash.rs)

## Deploy an app

Keep the service’s build script, entry point and systemd unit in its project. For example, a project with a checked-in `reporter.service` using an absolute `ExecStart` path can install it under the shell account on Linux.

```bash
install -Dm644 reporter.service "$HOME/.config/systemd/user/reporter.service"
systemctl --user daemon-reload
systemctl --user enable reporter.service
systemctl --user restart reporter.service
systemctl --user status reporter.service --no-pager
```

systemd owns the service’s process and restart policy. The unit’s journal is available with `journalctl --user -u reporter.service`. The account needs a running user service manager for these commands. Clungus previously deployed Diff Narrator this way. [Original service unit](https://github.com/BigClungus/clungus/blob/8c7f03f9725de17d2f94b077cf935b4e8b0a2049/claude-config/systemd/user/labs-diff-narrator.service)

For a service that should survive a guest rebuild, commit its unit, dependency lockfile and repeatable install command to its project. Keep a small `restore-apps.sh` in the operator-backed-up workspace listing the project revisions and install commands for the apps currently hosted there. Update that file in the same change that adds or retires an app. On a replacement guest it recreates enabled units from those projects. Store each service’s mutable data on the retained volume or include it in the backup set. If an app uses a public domain, record the target service, port and DNS or tunnel configuration with the project so recovery can verify the external route. [Guest and volume layout](../../docs/vm-recovery.md)

## Schedule a command

Keep the executable in the workspace. Register a Temporal Schedule with the ordinary CLI, using the same Temporal connection and namespace as the worker.

```bash
temporal schedule create \
  --schedule-id refresh-report --interval 1h --overlap-policy Skip \
  --workflow-id refresh-report --type RunCommand --task-queue clungus-jobs \
  --input '{"command":"./refresh.sh","cwd":"reports"}'
temporal schedule describe --schedule-id refresh-report
```

Each scheduled occurrence starts a workflow with its own operation ID. A nonzero exit, timeout or uncertain outcome fails that occurrence and includes the result in the failure details. Manage the schedule with Temporal’s existing pause, unpause and delete commands. [Temporal schedule CLI reference](https://docs.temporal.io/cli/command-reference/schedule)

## Recovery

`runCommand` commits a claim to `CLUNGUS_STATE_DIR/commands.sqlite` before spawning the shell. On exit it records the status, exit code and final 48 KiB of combined output. The shell has five minutes per invocation. On timeout the runner kills the Linux process group or the Windows shell process. Use a service manager for longer-lived processes.

A retry with the same operation ID and request reads the recorded result. When only a claim exists, the caller gets `unknown`. The first attempt may still be running, or it may have stopped before or after producing external effects. Inspect the service, artifact or other target and read the receipt again before deliberately starting a new operation. Retain the ledger across worker replacements and releases.
