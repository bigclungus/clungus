#!/usr/bin/env bash
# Invoke as root on the guest with the repo's app files staged in /var/lib/clungus/ranker/app.
set -euo pipefail
root=/var/lib/clungus/ranker
account=clungus-ranker
ts=/opt/clungus/tools/tailscale
node=/opt/clungus/current/bin/node
test -s "$root/owner.env"
if ! id "$account" >/dev/null 2>&1; then
  useradd --system --uid 19057 --user-group --home-dir "$root/data" --no-create-home --shell /sbin/nologin "$account"
fi
test "$(id -u "$account")" = 19057
install -d -o "$account" -g "$account" -m 0700 "$root/data"
if [[ ! -f $root/data/seeded ]]; then
  # Systemd reads the DB environment as root, then runs the importer under the app UID.
  systemd-run --unit="clungus-seed-$$" --pipe --wait --collect --quiet \
    -p User="$account" -p EnvironmentFile=/etc/clungus/local.env -p UMask=0077 \
    "$node" "$root/app/seed.mjs"
  touch "$root/data/seeded"
fi
install -m 0644 "$root/app/clungus-ranker.service" /etc/systemd/system/clungus-ranker.service
systemctl daemon-reload
systemctl enable clungus-ranker.service
systemctl restart clungus-ranker.service
"$ts" serve --bg --https=443 unix:/run/clungus-ranker/http.sock

