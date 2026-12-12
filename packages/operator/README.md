# Recovering Clungus

Run the operator from a separate host with a retained copy of the built CLI, access to PostgreSQL and Temporal, and an independent way to stop or replace the application VM. Store the verified worker artifacts and the VM management credentials outside Clungus's writable filesystem. The operator needs neither Discord nor model credentials. In a single-VM development installation, losing the VM also loses access to its local services.

## Control an incident

Run `pnpm operator init` with the operator's database role before starting workers. Give runtime roles read access to `clungus_control`. Reserve ownership and write access to that table and `clungus_release_history` for the operator. Use separate credentials for runtime data. Point `DATABASE_URL` at that PostgreSQL database. Point `TEMPORAL_ADDRESS` and `TEMPORAL_NAMESPACE` at the same endpoint and namespace as the workers. For the local plaintext Temporal connection used here, the operator can reach it through a private tunnel.

```sh
pnpm operator status
pnpm operator pause global
pnpm operator status room "$ROOM_ID"
pnpm operator pause job "$JOB_ID"
pnpm operator resume job "$JOB_ID"
pnpm operator stop job "$JOB_ID"
```

Use the room and job identifiers printed by `status`. A global or room hold gates new external effects. A job hold also pauses its workflow at the next model or tool boundary. Resuming a scope clears only that hold. A stopped job keeps a permanent hold and receives a Temporal cancellation request. Check the resulting job status to see when cancellation has finished. If Temporal is unreachable, a pause or stop preserves its database hold. Re-run the command after connectivity returns.

An already admitted Discord send or shell command can still finish. For a runaway process, use the VM management account to stop the worker or isolate the VM. An agent with root access could modify its own admission checks. The off-host management account, database privileges and artifact store provide the recovery boundary.

## Change the worker build

1. Keep the worker image or release directory under an immutable revision. Give the worker a unique `CLUNGUS_WORKER_BUILD_ID` such as its full Git commit and set `CLUNGUS_WORKER_DEPLOYMENT` (default `clungus`). Supplying a build ID enables pinned Worker Deployments. Local workers with both variables unset use unversioned polling.
2. Before a self-update, verify the running build and its retained artifact. Record the pair with `pnpm operator release record "$VERIFIED_REVISION" "$VERIFIED_BUILD_ID"`. The journal holds operator attestations. The actual routing state is in Temporal.
3. Start the candidate build alongside the current one. Use the same task queue, deployment name and namespace. Keep the prior build and its worker available for workflows already pinned to it.
4. Use the Temporal CLI on the operator host to confirm that the candidate polls the expected queue and to route new work to it. Record the new pair once the running candidate has been verified. [Temporal Worker Deployments](https://docs.temporal.io/production-deployment/worker-deployments)

```sh
temporal worker deployment version describe --deployment-name clungus --build-id "$CANDIDATE_BUILD_ID"
temporal worker deployment set-current-version --deployment-name clungus --build-id "$CANDIDATE_BUILD_ID"
```

## Recover after a bad self-update

1. Apply `pnpm operator pause global` and inspect `pnpm operator status`. Isolate the candidate VM from the host management plane if its code can bypass a hold.
2. Read `pnpm operator release list` and identify the last verified compatible artifact. Restore its worker from the retained artifact with the recorded build ID and original deployment name. Restore any required local job workspaces and command receipts from persistent storage.
3. Confirm the old worker is polling. Route new executions back to it with `temporal worker deployment set-current-version --deployment-name clungus --build-id "$VERIFIED_BUILD_ID"`. An execution already pinned to the faulty build may require a compatible repair build. Moving it to older code requires compatibility with its recorded history. [Temporal workflow versioning overrides](https://docs.temporal.io/cli/command-reference/workflow#update-options)
4. Inspect outstanding deliveries, job status, and the effects of any shell commands that were active. An uncertain shell or send may already have taken effect. Keep individual incident scopes on hold until reconciled, then run `pnpm operator resume global`.
