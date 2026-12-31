#!/bin/bash
# Run in the Linux distro owning the debugger. Preserve its host key on upgrades.
set -euo pipefail
umask 077
[[ $(id -u) == 0 ]] || { echo 'Run with sudo on the USB host.' >&2; exit 1; }
src=$(cd "$(dirname "$0")" && pwd)
base=/opt/clungus-ember-lab
config=/etc/clungus-ember-lab
unit=clungus-ember-lab.service
rules=99-clungus-ember-lab.rules
account=clungus-lab
export PATH=/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
[[ $# == 0 ]] || { echo "Run without arguments. Access is managed by the relay." >&2; exit 1; }
systemctl is-active --quiet systemd-udevd.service || {
  echo 'Start systemd and udev in the WSL distro before installing.' >&2
  exit 1
}
/usr/bin/python3 -EsB -c 'import sys; sys.exit(sys.version_info < (3,10))'
loader=$(command -v openFPGALoader) || { echo 'Install openFPGALoader on this host first.' >&2; exit 1; }
if ! "$loader" --list-boards 2>&1 | grep -iw tangnano20k >/dev/null; then
  echo 'The installed openFPGALoader does not list tangnano20k.' >&2
  exit 1
fi
stage=$(mktemp -d)
trap 'rm -r -- "$stage"' EXIT
bash "$src/fetch.sh" "$stage/lab"
cd "$stage/lab"
/usr/bin/python3 -EsB -m unittest test_server test_bridge

if ! getent passwd "$account" >/dev/null; then
  useradd --system --user-group --home-dir /nonexistent --no-create-home --shell /usr/sbin/nologin "$account"
fi
[[ $(id -gn "$account") == "$account" && $(getent passwd "$account" | cut -d: -f7) == /usr/sbin/nologin ]]
install -d -m 0750 -o root -g "$account" "$config"
# Generate once inside the dedicated host directory. Never place the secret
# in an argument, terminal, environment variable, build tree or shell variable.
if [[ ! -e $config/host.key && ! -L $config/host.key ]]; then
  /usr/bin/python3 -EsB - "$config/host.key" "$account" <<'PY'
import os, pwd, secrets, sys
account = pwd.getpwnam(sys.argv[2])
with os.fdopen(os.open(sys.argv[1], os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w") as f:
    f.write(secrets.token_hex(32) + "\n")
    f.flush()
    os.fchown(f.fileno(), account.pw_uid, account.pw_gid)
PY
fi

# A graceful stop drains programming operations before installing the new files.
if systemctl is-active --quiet "$unit"; then systemctl stop "$unit"; fi
install -d -m 0755 "$base"
install -m 0644 board.py server.py bridge.py revision "$base/"
printf 'LAB_LOADER=%s\n' "$loader" > "$config/loader"
install -m 0644 "$src/$unit" /etc/systemd/system/
install -m 0644 "$src/$rules" /etc/udev/rules.d/
udevadm control --reload-rules
for device in /sys/bus/usb/devices/*; do
  [[ -f $device/product && $(<"$device/product") == 'Tang Nano 20K Debugger' ]] || continue
  udevadm trigger --action=change --parent-match="$device"
done
udevadm settle --timeout=15
systemctl daemon-reload
systemctl enable --now "$unit"

# The bridge emits this public fingerprint only after it owns the device lock.
# Check the current invocation so a previous process cannot satisfy readiness.
invocation=$(systemctl show --property=InvocationID --value "$unit")
[[ $invocation =~ ^[0-9a-f]{32}$ ]]
for attempt in {1..50}; do
  if fingerprint=$(journalctl --no-pager -o cat "_SYSTEMD_INVOCATION_ID=$invocation" | grep -Ex '[a-f0-9]{64}') \
    && [[ $fingerprint =~ ^[0-9a-f]{64}$ ]] && systemctl is-active --quiet "$unit"; then
    printf 'Board host fingerprint: %s\n' "$fingerprint"
    exit 0
  fi
  sleep .2
done
echo 'Lab startup failed. Inspect journalctl -u clungus-ember-lab.' >&2
exit 1
