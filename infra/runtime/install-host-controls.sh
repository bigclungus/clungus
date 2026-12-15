#!/usr/bin/env bash
set -euo pipefail
[[ $EUID == 0 ]] || { echo 'Host controls must come from an operator release.' >&2; exit 1; }
src=$(dirname "$0")
install -d -m 0755 /opt/clungus/tools
install -o root -g root -m 0755 "$src/clungus-host" /opt/clungus/tools/clungus-host
policy=$(mktemp /etc/sudoers.d/.clungus-host.XXXXXXXX)
trap 'rm -f -- "$policy"' EXIT
cat >"$policy" <<'EOF'
clungus ALL=(root) NOPASSWD:NOSETENV: /opt/clungus/tools/clungus-host status legacy-voice, /opt/clungus/tools/clungus-host retire legacy-voice
EOF
chmod 0440 "$policy"
visudo -cf "$policy" >/dev/null
mv -Tf "$policy" /etc/sudoers.d/clungus-host
