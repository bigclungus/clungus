# Ember Lab host

Install this service in the Linux distro that owns the Tang Nano 20K USB debugger and UART. For Clungus this is **Ubuntu in WSL on the Windows host**. The Flatcar VM hosts the relay. Rebuilding the VM or restarting the shared desktop leaves the hardware service running.

The [board bridge](https://github.com/bigclungus/ember/tree/19f064f4e50e83400974f0a2b437e077dd9c91af/lab) makes outbound HTTPS requests to `https://apps.clung.us/ember-lab`. The relay authenticates IDE users. The bridge owns the reservation queue, enforces leases and controls the hardware. It opens no listening port. This directory owns deployment, USB permissions and startup. Installation verifies pinned source digests and runs the host tests. The service uses the installed files on each boot.

## First installation

1. In the USB-owning Ubuntu distro, enable [systemd](https://learn.microsoft.com/en-us/windows/wsl/systemd) and udev. Install Python 3.10+, curl, ca-certificates and [openFPGALoader](https://trabucayre.github.io/openFPGALoader/guide/install.html). Check that `openFPGALoader --list-boards` includes `tangnano20k`. Loader 0.13.1 was used for the physical SRAM test.
2. [Attach the debugger to WSL](https://learn.microsoft.com/en-us/windows/wsl/connect-usb). Stop any temporary bridge while the board is idle. Remove direct debugger and serial passthrough from the shared desktop container before admitting users. Direct USB access bypasses the queue. Keep just one matching board attached. The supplied udev rules select the SIPEED Tang Nano 20K Debugger and its second interface. The serial link is `/dev/ember-uart`.
3. From a Clungus checkout **in that distro**, run the following.

```sh
sudo bash infra/ember-lab/install.sh
systemctl status clungus-ember-lab
sudo -u clungus-lab test -w /dev/ember-uart
```

The installer provisions a non-login account and creates one random host key in `/etc/clungus-ember-lab/host.key` with mode 0600. The service prints its **public fingerprint** when it acquires the board lock. Never copy the host key into a workspace, chat, deployment command, shared desktop or IDE profile. The installer leaves existing keys alone and never programs or resets the device.

## Authorize the board

Verify the printed fingerprint with the operator at the USB host. On the relay VM, the authorized operator pins the verified 64-character SHA-256 fingerprint in `/var/lib/clungus/apps/data/ember-lab/board.sha256` as a single line. Write only the fingerprint. Replacing the pin changes which bridge can claim requests. Stop the previous bridge and wait for any active programming operation to finish before changing the pin.

A bridge waiting for approval keeps polling. Once approved, select **Lab → Sign in** in Ember desktop, complete the browser prompt and verify the holder, queue and UART status. The [hardware walkthrough](https://github.com/bigclungus/ember/tree/19f064f4e50e83400974f0a2b437e077dd9c91af/ide/latch) covers simulation, programming and the UART probe.

A temporary bridge started with `--pair` keeps its random key in memory. Every invocation has a new fingerprint. Use the installed WSL service for automatic startup with a stable identity. On upgrades from the standalone service, move legacy `~/.config/ember/lab.json` profiles aside in the IDE accounts to use relay sign-in.

## Optional HDMI sender

Install this separately in the WSL distro where the Tang capture service is reachable on loopback. The existing capture process owns the video card. Confirm its input is the intended FPGA before sharing it with signed-in Lab users. It must provide fresh frame metadata at `http://127.0.0.1:8787/health` and MJPEG at `/stream.mjpg`. If capture is running inside a container, first make these endpoints available to the WSL host on loopback only.

1. With systemd, Python 3.10+ and ca-certificates installed, run `sudo bash infra/ember-lab/install-video.sh` from the checkout on the capture host. The installer checks capture health and runs offline tests before enabling `clungus-ember-video.service`. It leaves the USB bridge, reservations and running design alone. It prints a **public video fingerprint**. Keep the dedicated private key in `/etc/clungus-ember-video/video.key` with mode 0600, owned by `clungus-video`.
2. On the relay VM, verify the fingerprint with the capture operator and save only that 64-character lowercase hex fingerprint as one line in `/var/lib/clungus/apps/data/ember-lab/video.sha256`. Leave `board.sha256` unchanged. The relay reads the video pin live. When replacing a temporary sender, stop that sender after switching the pin.
3. Sign in to **RTL → Lab** and open **HDMI**. No board reservation is required to watch. The sender polls for viewers once a second when idle and forwards JPEGs only on demand. It targets 30 fps and drops old batches if uploads fall behind. The relay also serves fresh snapshots to earlier IDE versions.

Inspect `sudo cat /run/clungus-ember-video/stats.json` for the sender state and delivery counts. If it says `unpaired`, compare the video pin with the public fingerprint in `journalctl -u clungus-ember-video`. If it says `retrying`, check the local capture endpoints and outbound HTTPS. Rerun the installer to upgrade the video sender while preserving its key. To stop sharing, disable the sender with `sudo systemctl disable --now clungus-ember-video` and remove the relay's video pin.

## Operations

- The daemon starts when Ubuntu boots and retries the UART when the device arrives. Windows controls USB attachment. After a Windows reboot or cable reconnect, check whether the device is attached to WSL. With the board idle, check JTAG using `sudo -u clungus-lab openFPGALoader -b tangnano20k --detect`.
- Inspect `journalctl -u clungus-ember-lab`. If the bridge is waiting, verify the pinned host fingerprint and outbound HTTPS access. If UART is offline, check the WSL serial driver and permissions on `/dev/ember-uart`.
- The defaults are volatile SRAM and UART at 115200 baud. To allow persistent writes, put `LAB_OPTIONS=--allow-flash` in root-owned `/etc/clungus-ember-lab/options` and restart the service while idle. Physical reset or power cycling can reload the stored design.
- Rerun `sudo bash infra/ember-lab/install.sh` for an upgrade. Change the revision and checksums together in `fetch.sh` when updating the pin to a new Ember build. The installed revision is in `/opt/clungus-ember-lab/revision`.
- To rotate the host identity, stop the service while idle, move the old host key to secure storage, rerun the installer and verify and pin the new public fingerprint. A normal stop waits for ongoing device operations. Restarting clears in-memory reservations. To stop automatic startup run `sudo systemctl disable --now clungus-ember-lab`.
