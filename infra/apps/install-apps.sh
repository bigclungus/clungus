#!/usr/bin/env bash
set -euo pipefail
src=$(dirname "$(realpath "$0")")
base=/var/lib/clungus/platform/apps
install -d -m 0755 "$base" /opt/clungus/tools
install -m 0755 "$src/clungus-app" "$base/clungus-app"
install -m 0644 "$src/router.mjs" "$base/router.mjs"
ln -sfn "$base/clungus-app" /opt/clungus/tools/clungus-app
install -d -o clungus -g clungus -m 0700 /var/lib/clungus/apps /var/lib/clungus/apps/routes
# Applies to existing app units as well as newly published releases.
install -d -m 0755 /etc/systemd/user/clungus-app-.service.d
printf '[Service]\nTimeoutStopSec=5s\n' >/etc/systemd/user/clungus-app-.service.d/stop.conf
runuser -u clungus -- env XDG_RUNTIME_DIR="/run/user/$(id -u clungus)" systemctl --user daemon-reload
cat >/etc/systemd/system/clungus-app-router.service <<'EOF'
[Unit]
Description=Clungus public app router
RequiresMountsFor=/var/lib/clungus
After=network.target
[Service]
User=clungus
ExecStart=/opt/clungus/current/bin/node /var/lib/clungus/platform/apps/router.mjs
Restart=always
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable clungus-app-router.service
systemctl restart clungus-app-router.service
private=/var/lib/clungus/private/apps-tunnel
if [[ -s /var/lib/clungus/private/pocket-id/encryption-key ]]; then
  bash "$src/install-pocket-id.sh"
fi
if [[ -f $private/credentials.json && -x $base/cloudflared ]]; then
  uuid=$(/opt/clungus/current/bin/node -e 'const id=require(process.argv[1]).TunnelID;if(!/^[a-f0-9-]{36}$/.test(id))process.exit(1);console.log(id)' "$private/credentials.json")
  ingress=$(mktemp "$private/ingress.XXXXXX")
  trap 'rm -f -- "$ingress"' EXIT
  cat >"$ingress" <<EOF
tunnel: $uuid
credentials-file: $private/credentials.json
ingress:
  - hostname: apps.clung.us
    service: http://127.0.0.1:18780
EOF
  if [[ -f $private/dashboard-access.env ]]; then
    cat >>"$ingress" <<'EOF'
  - hostname: dashboard.clung.us
    service: http://127.0.0.1:18781
    originRequest:
      httpHostHeader: dashboard.clung.us
EOF
  fi
  pocket_id_group=''
  if [[ -s $private/pocket-id-bootstrap.env || -f $private/pocket-id-enrolled ]]; then
    pocket_id_group='SupplementaryGroups=clungus-pocket-id'
    cat >>"$ingress" <<'EOF'
  - hostname: id.clung.us
    service: unix:/run/clungus-pocket-id/http.sock
    originRequest:
      httpHostHeader: id.clung.us
EOF
    if [[ -s $private/pocket-id-bootstrap.env ]]; then
      team=$(sed -n 's/^TEAM=//p' "$private/pocket-id-bootstrap.env")
      audience=$(sed -n 's/^AUDIENCE=//p' "$private/pocket-id-bootstrap.env")
      [[ $team =~ ^[a-z0-9-]+$ && $audience =~ ^[a-f0-9]{64}$ ]]
      cat >>"$ingress" <<EOF
      access:
        required: true
        teamName: $team
        audTag:
          - $audience
EOF
    fi
  fi
  printf '  - service: http_status:404\n' >>"$ingress"
  "$base/cloudflared" tunnel --config "$ingress" ingress validate
  mv -f "$ingress" "$private/config.yml"
  cat >/etc/systemd/system/clungus-app-tunnel.service <<EOF
[Unit]
Description=Clungus public apps tunnel
RequiresMountsFor=/var/lib/clungus
Wants=network-online.target clungus-app-router.service
After=network-online.target clungus-app-router.service
[Service]
DynamicUser=yes
$pocket_id_group
LoadCredential=config.yml:$private/config.yml
LoadCredential=credentials.json:$private/credentials.json
ExecStart=$base/cloudflared tunnel --no-autoupdate --config %d/config.yml --credentials-file %d/credentials.json run $uuid
Restart=always
RestartSec=3
NoNewPrivileges=yes
[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload
  systemctl enable --now clungus-app-tunnel.service
fi
