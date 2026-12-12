# Trashcan adapter publication

On the Windows host, run `powershell.exe -ExecutionPolicy RemoteSigned -File .\infra\trashcan\Install-Pickup.ps1` to install or update the WSL publisher and the **Clungus Adapter Pickup** scheduled task. The task runs as the signed-in Windows user, including while the workstation is locked. Its two-minute polling interval resumes when the host and VM are available.

The trainer stages `/home/core/clungus-adapters/clungus-a3b-vN.gguf` on the VM first, then atomically replaces `latest.json` in that directory. Each version identifies immutable bytes. The manifest has this shape:

```json
{"version":"v2","file":"clungus-a3b-v2.gguf","sha256":"37f4841e70c871174eef0e26472f0762eebfb3164cd130f2e03d914ce203605d"}
```

Pickup uses the operator SSH identity and the active VM's pinned host key. It checks the filename and SHA-256, installs the adapter under `/etc/trashcan-ai/adapters`, and appends a versioned preset based on Trashcan's current A3B configuration. It hot-reloads the preset catalog, queues a synthetic completion, and appends the alias to the existing relay resource after the completion succeeds. A successful local relay catalog check writes `.clungus/adapter-pickup/published.json`. A later poll skips that manifest. Failed runs retry. If several manifests arrive between polls, pickup processes the version named by the current manifest.

Use `Get-ScheduledTaskInfo -TaskName 'Clungus Adapter Pickup'` for task status. Use `Disable-ScheduledTask -TaskName 'Clungus Adapter Pickup'` to suspend polling. Published aliases continue serving. Discord model selection is managed separately.
