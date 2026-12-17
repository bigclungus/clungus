#!/usr/bin/env bash
# Regenerate the homepage app index whenever a published app route changes.
# Idempotent: safe to run again on an existing guest.
set -euo pipefail
apps_root=${CLUNGUS_APPS_ROOT:-/var/lib/clungus/apps}
script=${CLUNGUS_APP_INDEX_SCRIPT:-/var/lib/clungus/workspace/clungus/infra/apps/app-index.mjs}
node=/opt/clungus/current/bin/node
[[ -x $node ]] || node=$(command -v node)
units="$HOME/.config/systemd/user"
install -d "$units"
cat >"$units/clungus-app-index.service" <<EOF
[Unit]
Description=Regenerate the Clungus homepage app index
[Service]
Type=oneshot
ExecStart=$node $script --write
EOF
cat >"$units/clungus-app-index.path" <<EOF
[Unit]
Description=Regenerate the Clungus homepage app index when published routes change
[Path]
PathChanged=$apps_root/routes
Unit=clungus-app-index.service
[Install]
WantedBy=paths.target
EOF
systemctl --user daemon-reload
systemctl --user enable --now clungus-app-index.path
systemctl --user start clungus-app-index.service
systemctl --user is-active clungus-app-index.path
systemctl --user show clungus-app-index.service -p Result -p ExecMainStatus --value
echo "$apps_root/data/clungus/index.json"
