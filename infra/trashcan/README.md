# Trashcan adapter publication

On the Windows host, run `powershell.exe -ExecutionPolicy RemoteSigned -File .\infra\trashcan\Install-Pickup.ps1` to install or update the WSL publisher and the **Clungus Adapter Pickup** scheduled task. The task runs as the signed-in Windows user, including while the workstation is locked. Its two-minute polling interval resumes when the host and VM are available.

The trainer stages `/home/core/clungus-adapters/clungus-a3b-vN.gguf` on the VM first, then atomically replaces `latest.json` in that directory. Each version identifies immutable bytes. The manifest has this shape:

```json
{"version":"v2","file":"clungus-a3b-v2.gguf","sha256":"37f4841e70c871174eef0e26472f0762eebfb3164cd130f2e03d914ce203605d"}
```

Pickup uses the operator SSH identity and the active VM's pinned host key. It checks the filename and SHA-256, installs the adapter under `/etc/trashcan-ai/adapters`, and appends a versioned preset based on Trashcan's current A3B configuration. It hot-reloads the preset catalog, queues a synthetic completion, and appends the alias to the existing relay resource after the completion succeeds. A successful local relay catalog check writes `.clungus/adapter-pickup/published.json`. A later poll skips that manifest. Failed runs retry. If several manifests arrive between polls, pickup processes the version named by the current manifest.

Use `Get-ScheduledTaskInfo -TaskName 'Clungus Adapter Pickup'` for task status. Use `Disable-ScheduledTask -TaskName 'Clungus Adapter Pickup'` to suspend polling. Published aliases continue serving. Discord model selection is managed separately.

## Adapter bases

For v5, stage the adapter first, then atomically replace the manifest with:

```json
{"version":"v5","file":"clungus-a3b-v5.gguf","sha256":"<actual adapter SHA-256>","base":"OpenUncensored/Qwen4-35B-A3B-Uncensored"}
```

Use that exact `base` for later adapters trained on the same edit. Omitting `base` selects stock Qwen4 on versions other than v5. Unknown bases and changes to the base of an existing version are rejected. Older receipts without a base refer to stock Qwen4.

The [edited preset](openuncensored.ini) references the GGUF and matching BF16 vision projector from [revision 81a0b3d of the publisher's repository](https://huggingface.co/OpenUncensored/Qwen4-35B-A3B-Uncensored-GGUF/tree/81a0b3d826fcfb27cdc3a04ee91df94218a451d7). On host recovery, restore these exact files at the paths in the preset, verify the following SHA-256 values, restore the preset in `/etc/trashcan-ai/models.ini`, and refresh the local router with `GET /models?reload=1`.

| File | SHA-256 |
| --- | --- |
| Q4_K_M model | `15de1f950864ffa55ab2dcfe1da06addb69cff87e83538afed2165024d329e05` |
| BF16 projector | `b655d0bee61dd8c7832840d775fc184bf264d606412f1bf19967b5fd2416fead` |

After staging, check the published receipt for the expected version, base and adapter digest. On Trashcan, `GET http://127.0.0.1:9931/models` exposes the versioned preset's effective `--model`, `--mmproj`, and `--lora` arguments. To verify team routing, send a synthetic completion through the team relay with the versioned model ID.
