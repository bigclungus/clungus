#!/usr/bin/env bash
set -euo pipefail

version=3.1.0
checksum=7ee1dc173f3366a4133798143830121d609d2c65f290eff6dff4deacad9d6237
account=clungus-pocket-id
base=/var/lib/clungus/platform/pocket-id
data=/var/lib/clungus/pocket-id
private=/var/lib/clungus/private/pocket-id
binary=$base/pocket-id
key=$private/encryption-key

[[ $(uname -m) == x86_64 ]] || { echo 'This Pocket ID release is pinned for x86_64.' >&2; exit 1; }
getent group "$account" >/dev/null || groupadd --system "$account"
getent passwd "$account" >/dev/null || useradd --system --gid "$account" --no-create-home --home-dir "$data" --shell /usr/sbin/nologin "$account"
install -d -m 0755 "$base"
install -d -m 0700 "$private"
install -d -m 0700 -o "$account" -g "$account" "$data"

temporary=$(mktemp "$base/.download.XXXXXX")
trap 'rm -f -- "$temporary"' EXIT
if [[ ! -x $binary ]] || ! printf '%s  %s\n' "$checksum" "$binary" | sha256sum --check --status; then
  curl --fail --silent --show-error --location --proto '=https' --max-time 180 \
    "https://github.com/pocket-id/pocket-id/releases/download/v$version/pocket-id_linux_amd64" -o "$temporary"
  printf '%s  %s\n' "$checksum" "$temporary" | sha256sum --check --status
  chmod 0755 "$temporary"
  mv -f "$temporary" "$binary"
fi
if [[ ! -s $key ]]; then
  [[ ! -e $data/data/pocket-id.db ]] || { echo 'Restore the Pocket ID encryption key for the existing database.' >&2; exit 1; }
  (umask 077; openssl rand -base64 32 >"$key.new"; mv -f "$key.new" "$key")
fi

cat >/etc/systemd/system/clungus-pocket-id.service <<EOF
[Unit]
Description=Clungus Pocket ID
RequiresMountsFor=$base $data $private
After=network-online.target
[Service]
User=$account
Group=$account
WorkingDirectory=$data
RuntimeDirectory=clungus-pocket-id
RuntimeDirectoryMode=0750
LoadCredential=encryption-key:$key
Environment=APP_URL=https://id.clung.us
Environment=UNIX_SOCKET=/run/clungus-pocket-id/http.sock
Environment=UNIX_SOCKET_MODE=0660
Environment=TRUST_PROXY=true
Environment=TRUSTED_PLATFORM=CF-Connecting-IP
ExecStart=/usr/bin/env ENCRYPTION_KEY_FILE=%d/encryption-key $binary
Restart=on-failure
RestartSec=5
NoNewPrivileges=yes
PrivateTmp=yes
ProtectHome=yes
ProtectSystem=strict
ReadWritePaths=$data
[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable --now clungus-pocket-id.service
