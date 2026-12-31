# Ember Lab host

Install this once on the Linux host that owns the Tang Nano 20K USB debugger and UART. For Clungus this is **Ubuntu in WSL on the Windows host**. The Flatcar guest runs the bot. Rebuilding that VM or restarting the desktop container should leave the board service and active leases alone.

The server lives in [Ember alongside the IDE client](https://github.com/bigclungus/ember/tree/1d202dba754ab38c3296c0dfd160e86a8c1e9f0c/lab). This directory owns installation, USB permissions and startup. The installer downloads the pinned Python sources, verifies each digest and runs their tests before replacing the service. It never fetches code at boot.

## First installation

1. In the USB-owning Ubuntu distro, enable [systemd](https://learn.microsoft.com/en-us/windows/wsl/systemd) and udev. Install Python 3.10+, curl, ca-certificates and [openFPGALoader](https://trabucayre.github.io/openFPGALoader/guide/install.html). Check that `openFPGALoader --list-boards` includes `tangnano20k`. Loader 0.13.1 was used for the physical SRAM test.
2. [Attach the debugger to WSL](https://learn.microsoft.com/en-us/windows/wsl/connect-usb). Give this service exclusive use. Remove direct debugger and serial passthrough from any shared desktop container before admitting users, since direct USB access bypasses the queue. Keep just one matching board attached. The supplied udev rules select the SIPEED Tang Nano 20K Debugger and its second interface. The serial link is `/dev/ember-uart`.
3. From a Clungus checkout **in that distro**, run the following. Replace the example names with the approved participants. The installer creates a non-login service account, an individual key per name and private profiles. It never programs or resets the board.

```sh
sudo bash infra/ember-lab/install.sh Alice Bob
systemctl status clungus-ember-lab
sudo -u clungus-lab test -w /dev/ember-uart
```

The install checks an authenticated status request. The daemon starts on each Ubuntu boot and retries the serial port if the device arrives later. Windows still owns USB attachment. If WSL is stopped there is no lab process. After a Windows reboot or cable reconnect check that the debugger is attached to WSL. With the board idle, check JTAG access using `sudo -u clungus-lab openFPGALoader -b tangnano20k --detect`.

## Private access

The server listens on `127.0.0.1:9173` in the Ubuntu distro. No public route or firewall opening is installed. Deliver only each person's `/etc/clungus-ember-lab/private/<name>.lab.json` through a private channel. Keep both copies of `keys.json` on the host. Never put participant credentials in the shared desktop, a workspace or a message.

Install the personal profile at `~/.config/ember/lab.json` with mode 0600 on the participant's computer. For remote clients use an authorized SSH account that can forward to the lab port in the same distro. A forwarding-only account is sufficient.

```sh
ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:9173:127.0.0.1:9173 user@board-host
```

In Ember desktop select **FPGA → Board Lab and UART → Use local profile**. Everyone with a profile can spectate. Take control or join the queue to program, reset or write to serial. See the [hardware walkthrough](https://github.com/bigclungus/ember/tree/1d202dba754ab38c3296c0dfd160e86a8c1e9f0c/ide/latch).

## Operations

- Inspect `journalctl -u clungus-ember-lab`. A waiting UART usually means the USB device is detached, the WSL kernel lacks the serial driver, or a udev rule didn't match. Check the device link and permissions first.
- The default is volatile SRAM and UART at 115200 baud. To enable persistent writes deliberately, put `LAB_OPTIONS=--allow-flash` in root-owned `/etc/clungus-ember-lab/options`. Restart the service while idle. Physical reset or power cycling can reload the stored design.
- Coordinate maintenance first. Rerun `sudo bash infra/ember-lab/install.sh` **without names** for an upgrade. Existing keys are preserved. Source updates require updating the revision and checksums together in `fetch.sh`. The running revision is in `/opt/clungus-ember-lab/revision`.
- For a complete credential rotation, stop the service while idle, move the entire root-only `private` directory aside securely, then rerun installation with the new participant list and distribute new profiles. The installer updates the service account’s copy of the key map from the private directory.
- A normal stop waits for ongoing programming. Restarting clears the in-memory queue and reservations. To stop future automatic startup run `sudo systemctl disable --now clungus-ember-lab`.
