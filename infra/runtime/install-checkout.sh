#!/usr/bin/env bash
# Called by the operator after installing its trusted base runtime.
set -euo pipefail
[[ $EUID == 0 ]] || { echo 'install-checkout.sh needs root' >&2; exit 1; }
base=/opt/clungus/current
data=/var/lib/clungus
mountpoint -q "$data"
test -r "$base/source.bundle"
test -x "$base/bin/pnpm"
install -d -m 0755 /opt/clungus/tools
install -m 0755 "$base/infra/runtime/clungus-runtime" /opt/clungus/tools/clungus-runtime
if [[ -r $base/infra/runtime/clungus-model ]]; then
  install -m 0755 "$base/infra/runtime/clungus-model" /opt/clungus/tools/clungus-model
  install -d -m 0755 /opt/bin
  ln -sfn /opt/clungus/tools/clungus-model /opt/bin/clungus-model
fi
install -d -o clungus -g clungus -m 0755 "$data/runtime-inbox"
# The checkout is agent-controlled. Run every Git command and all operations on
# its contents, including initial creation, as that account.
runuser -u clungus -- env HOME="$data/home" PATH="$base/bin:/opt/clungus/tools:/usr/bin:/bin" \
  /opt/clungus/tools/clungus-runtime init-checkout
