#!/bin/bash
# Run in the Linux distro owning the debugger. First install takes one or more
# participant names. Repeat with no arguments to keep the same identities.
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
if [[ -e $config/private ]]; then
  [[ -s $config/private/keys.json && $# == 0 ]] || {
    echo 'Existing profiles. Upgrade without arguments. See README for credential changes.' >&2
    exit 1
  }
elif [[ $# == 0 ]]; then
  echo 'First install requires individual participant names.' >&2
  exit 1
fi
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
/usr/bin/python3 -EsB -m unittest test_server

if ! getent passwd "$account" >/dev/null; then
  useradd --system --user-group --home-dir /nonexistent --no-create-home --shell /usr/sbin/nologin "$account"
fi
[[ $(id -gn "$account") == "$account" && $(getent passwd "$account" | cut -d: -f7) == /usr/sbin/nologin ]]
install -d -m 0750 -o root -g "$account" "$config"
if [[ ! -d $config/private ]]; then
  /usr/bin/python3 -EsB provision.py "$config/private" "$@"
fi
/usr/bin/python3 -EsB -c 'import sys, server; server.read_keys(sys.argv[1])' "$config/private/keys.json"

# A graceful stop drains programming operations before installing the new files.
if systemctl is-active --quiet "$unit"; then systemctl stop "$unit"; fi
install -d -m 0755 "$base"
install -m 0644 board.py server.py provision.py revision "$base/"
install -m 0600 -o "$account" -g "$account" "$config/private/keys.json" "$config/keys.json"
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

# Require an authenticated response from this service. Do not log key material
# or UART data. A detached board can be connected later.
if ! /usr/bin/python3 -EsB - "$config/private/keys.json" <<'PY'
import http.client, json, sys, time
with open(sys.argv[1]) as f:
    name, key = next(iter(json.load(f).items()))
for _ in range(50):
    c = http.client.HTTPConnection('127.0.0.1', 9173, timeout=2)
    try:
        c.request('GET', '/state', headers={'Authorization': 'Bearer ' + key})
        r = c.getresponse()
        if r.status == 200:
            state = json.load(r)
            if state.get('me') == name and state.get('programmer'):
                print('Lab ready. UART ' + ('connected.' if state['uart'] else 'waiting for USB.'))
                sys.exit(0)
    except (OSError, ValueError, http.client.HTTPException):
        pass
    finally:
        c.close()
    time.sleep(.2)
sys.exit(1)
PY
then
  echo 'Lab startup failed. Inspect journalctl -u clungus-ember-lab.' >&2
  exit 1
fi
systemctl is-active "$unit"
