#!/bin/bash
# Install only the video sender. The existing MJPEG producer owns the camera.
set -euo pipefail
umask 077
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
[[ $(id -u) == 0 && $# == 0 ]] || { echo 'Run with sudo on the capture host.' >&2; exit 1; }
src=$(cd "$(dirname "$0")" && pwd)
base=/opt/clungus-ember-video
config=/etc/clungus-ember-video
account=clungus-video
unit=clungus-ember-video.service
[[ -d /run/systemd/system ]] || { echo 'Enable systemd first.' >&2; exit 1; }
if ! getent passwd "$account" >/dev/null; then
  useradd --system --user-group --home-dir /nonexistent --no-create-home --shell /usr/sbin/nologin "$account"
fi
[[ $(id -u "$account") != 0 && $(id -Gn "$account") == "$account" &&
   $(getent passwd "$account" | cut -d: -f7) == /usr/sbin/nologin ]] || {
  echo 'The video sender requires its own unprivileged system account.' >&2
  exit 1
}

# Check the source from the account that will consume it. Never follow a
# redirect or forward capture data, headers or the video key during this check.
runuser -u "$account" -- /usr/bin/python3 -IB - <<'PY'
import http.client, json, sys
from contextlib import closing
if sys.version_info < (3, 10):
    sys.exit("Install Python 3.10 or newer.")
try:
    with closing(http.client.HTTPConnection("127.0.0.1", 8787, timeout=3)) as source:
        source.request("GET", "/health")
        with source.getresponse() as reply:
            data = reply.read(4097)
            status = json.loads(data) if reply.status == 200 and len(data) <= 4096 else None
            if (not isinstance(status, dict) or not isinstance(status.get("picture"), str)
                    or type(status.get("frame")) is not int or status["frame"] < 0
                    or type(status.get("age_ms")) not in (float, int) or not 0 <= status["age_ms"] < 5000):
                raise ValueError
except (ValueError, OSError, http.client.HTTPException):
    sys.exit("No fresh capture at http://127.0.0.1:8787/health. Check the HDMI capture service.")
PY

stage=$(mktemp -d)
trap 'rm -r -- "$stage"' EXIT
install -m 0644 "$src/video.py" "$src/test_video.py" "$src/$unit" "$stage/"
chmod 0755 "$stage"
runuser -u "$account" -- /usr/bin/python3 -IB -m unittest discover -s "$stage" -p test_video.py >&2

install -d -m 0750 -o root -g "$account" "$config"
# Reuse the key on upgrades, and refuse unsafe files before restarting.
/usr/bin/python3 -IB - "$config/video.key" "$account" <<'PY'
import os, pwd, re, secrets, stat, sys
path, user = sys.argv[1:]
account = pwd.getpwnam(user)
try:
    fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
except FileExistsError:
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as f:
        info = os.fstat(f.fileno())
        if (not stat.S_ISREG(info.st_mode) or stat.S_IMODE(info.st_mode) != 0o600
                or info.st_uid != account.pw_uid or not re.fullmatch(rb"[0-9a-fA-F]{64}(?:\r?\n)?", f.read(67))):
            sys.exit("Invalid video key. Check its owner, format and permissions.")
else:
    with os.fdopen(fd, "w") as f:
        f.write(secrets.token_hex(32) + "\n")
        f.flush()
        os.fchown(f.fileno(), account.pw_uid, account.pw_gid)
PY

install -d -m 0755 -o root -g root "$base"
install -m 0644 "$stage/video.py" "$base/"
install -m 0644 "$stage/$unit" /etc/systemd/system/
systemctl daemon-reload
systemctl enable "$unit" >&2
systemctl restart "$unit"

# Match only the public fingerprint emitted by this invocation.
invocation=$(systemctl show --property=InvocationID --value "$unit")
[[ $invocation =~ ^[0-9a-f]{32}$ ]]
for attempt in {1..50}; do
  if fingerprint=$(journalctl --no-pager -o cat "_SYSTEMD_INVOCATION_ID=$invocation" | grep -Ex '[a-f0-9]{64}') \
    && [[ $fingerprint =~ ^[a-f0-9]{64}$ ]] && systemctl is-active --quiet "$unit"; then
    printf '%s\n' "$fingerprint"
    exit 0
  fi
  sleep .2
done
echo 'Video sender startup failed. Inspect journalctl -u clungus-ember-video.' >&2
exit 1
