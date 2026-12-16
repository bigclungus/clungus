#!/usr/bin/env bash
set -euo pipefail
umask 077
cd "$(dirname "$(realpath "$0")")"
[[ $(id -un) == clungus ]] || { echo 'Run as the clungus service user.' >&2; exit 1; }
export XDG_RUNTIME_DIR="/run/user/$(id -u)"
units="$HOME/.config/systemd/user"
base="$HOME/.local/share/clungcraft-public"
data=/var/lib/clungus/apps/data/clungcraft
mkdir -p "$units" "$base" "$data"
mkdir -p "$data/deaths"
install -m 0600 feed.mjs "$base/feed.mjs.new"
mv -T "$base/feed.mjs.new" "$base/feed.mjs"
install -m 0644 clungcraft-public.{socket,service} "$units/"
systemctl --user daemon-reload
systemctl --user enable --now clungcraft-public.socket
systemctl --user try-restart clungcraft-public.service
# Verify that the feed is responding before switching the app route.
curl --fail --silent --show-error --max-time 8 --unix-socket "$data/watch.sock" http://localhost/state >/dev/null
/opt/clungus/tools/clungus-app publish clungcraft ./app
