#!/usr/bin/env bash
# Provisioned via SSH on a Flatcar guest. See infra/vbox/guest.md.
set -euo pipefail
umask 077
data=/var/lib/clungus
cfg=/etc/clungus
helper=/opt/clungus/tools/guest.sh
units=/etc/systemd/system
stage=/home/core/clungus-stage
device=/dev/disk/by-id/ata-VBOX_HARDDISK_CLUNGUS-WORK
release=/opt/clungus/current
ts=/opt/clungus/tools/tailscale
pg_image=postgres:17.9-bookworm@sha256:3a69b9de644363f30110fbaa78b9e3298ce71bb1aa9124c0b0ceb0a2602c3283
temporal_image=temporalio/temporal:1.10.2@sha256:0e282b7ca9b5e3ba6abfae258d44285e6818a03c214806828a9db7de07247af5
ts_image=tailscale/tailscale:v1.106.4@sha256:991a8f247d3f4c4eb21e4dfe8adfaa10636b2890b51a2ffaf7307151e20478bd
uid_clungus=19050
die() { echo "$*" >&2; exit 1; }
cache_image() {
  docker image inspect "$1" >/dev/null 2>&1 || docker pull "$1"
}
has_setting() {
  "$destination/bin/node" -e '
    const value = require("node:util").parseEnv(require("node:fs").readFileSync(process.argv[2], "utf8"))[process.argv[1]];
    process.exit(value?.trim() ? 0 : 1);
  ' "$1" "$2"
}

# The optional RelayPool installation and its team enrollment live on the work disk.
configure_relaypool() {
  local root=$data/relaypool
  mountpoint -q "$data" || die "RelayPool needs the working disk"
  [[ -x $root/bin/relaypool ]] || die "Missing RelayPool executable"
  if ! id clungus-relay >/dev/null 2>&1; then
    useradd --system --uid 19053 --user-group --home-dir "$root/state" --no-create-home --shell /sbin/nologin clungus-relay
  fi
  [[ $(id -u clungus-relay) == 19053 ]] || die "RelayPool account mismatch"
  install -d -m 0700 -o clungus-relay -g clungus-relay "$root/state"
  local envfile=$data/private/relaypool.env key
  if [[ ! -s $envfile ]]; then
    key=$(openssl rand -hex 32)
    printf 'RELAYPOOL_API_KEY=%s\n' "$key" >"$envfile.new"
    mv -T "$envfile.new" "$envfile"
  fi
  cat >"$units/clungus-relaypool.service" <<EOF
[Unit]
Description=RelayPool team inference router
PartOf=clungus.target
After=clungus-dns.service network-online.target
Wants=clungus-dns.service network-online.target
RequiresMountsFor=$root
[Service]
User=clungus-relay
Group=clungus-relay
Environment=RELAYPOOL_HOME=$root/state
Environment=RELAYPOOL_LISTEN=127.0.0.1:11458
EnvironmentFile=$envfile
ExecStart=$root/bin/relaypool serve
NoNewPrivileges=yes
Restart=on-failure
RestartSec=3
[Install]
WantedBy=clungus.target
EOF
  install -d -m 0755 "$units/clungus-worker.service.d"
  printf '[Unit]\nWants=clungus-relaypool.service\nAfter=clungus-relaypool.service\n[Service]\nEnvironmentFile=%s\n' "$envfile" >"$units/clungus-worker.service.d/relaypool.conf"
  systemctl daemon-reload
  systemctl enable clungus-relaypool.service
}

# Only the operator can opt in or supply the root service definitions. Never
# install units from a checkout or the worker's writable home directory.
craft_root=$data/private/craft
craft_units=(clungus-camera.service clungus-craft-worker.service clungus-craft-overlay.service)
craft_input() {
  local mode
  [[ -f $1 && ! -L $1 ]] || die "Missing or unsafe Clungcraft file $1"
  mode=$(stat -c '%u:%a' "$1")
  [[ $mode == 0:600 || $mode == 0:400 || ( $mode == 0:644 && ${2:-} == public ) ]] ||
    die "Expected root-owned Clungcraft file with restricted permissions at $1"
}

check_craft_env() {
  local LC_ALL=C role=$1 file=$craft_root/$1.env line key value seen=' '
  [[ -e $file || -L $file ]] || return 0
  craft_input "$file"
  tr -d '\000' <"$file" | cmp -s - "$file" || die "Binary data in $file"
  # Limit each service to its own assignments. Never source these files.
  while IFS= read -r line || [[ -n $line ]]; do
    key=${line%%=*}
    value=${line#*=}
    case "$role:$key" in
      gateway:CLUNGCRAFT_WATCH_URL) [[ $value == http://127.0.0.1:8766 ]] ;;
      gateway:CLUNGCRAFT_CONSOLE_OWNER|gateway:CLUNGCRAFT_CONSOLE_GUILD)
        [[ $value =~ ^[1-9][0-9]{14,19}$ ]] ;;
      gateway:CLUNGCRAFT_WATCH_CHANNEL_IDS|gateway:CLUNGCRAFT_CONSOLE_CHANNEL_IDS|chat:CLUNGCRAFT_CHAT_CHANNEL_IDS)
        [[ $value =~ ^[1-9][0-9]{14,19}(,[1-9][0-9]{14,19})*$ ]] ;;
      worker:CLUNGCRAFT_RELAY_URL) [[ $value =~ ^http://127[.]0[.]0[.]1:([1-9][0-9]{0,4})/v1$ ]] && (( BASH_REMATCH[1] <= 65535 )) ;;
      worker:CLUNGCRAFT_RELAY_POOL) [[ $value =~ ^[A-Za-z0-9_-]{1,96}$ && $value != auto ]] ;;
      worker:CLUNGCRAFT_MODEL) [[ $value =~ ^[A-Za-z0-9_./:+-]{1,160}$ && $value != auto && $value != pool:* ]] ;;
      *) die "Unexpected setting in $file" ;;
    esac || die "Invalid setting in $file"
    [[ $line == *=* && $seen != *" $key "* ]] || die "Invalid or duplicate assignment in $file"
    seen+="$key "
  done <"$file"
  if [[ $role == gateway ]]; then
    if [[ $seen == *' CLUNGCRAFT_CONSOLE_'* ]]; then
      [[ $seen == *' CLUNGCRAFT_CONSOLE_CHANNEL_IDS '* && $seen == *' CLUNGCRAFT_CONSOLE_OWNER '* &&
         $seen == *' CLUNGCRAFT_CONSOLE_GUILD '* ]] || die "Incomplete Minecraft console settings"
      if [[ $seen != *' CLUNGCRAFT_WATCH_'* ]]; then return 0; fi
    fi
    [[ $seen == *' CLUNGCRAFT_WATCH_URL '* && $seen == *' CLUNGCRAFT_WATCH_CHANNEL_IDS '* ]] ||
      die "Clungcraft watch requires both a loopback origin and an explicit channel list"
  fi
}

craft_console_enabled() {
  [[ -f $craft_root/gateway.env ]] && grep -q '^CLUNGCRAFT_CONSOLE_OWNER=' "$craft_root/gateway.env"
}

prepare_craft() {
  local dir file id tag=clungcraft-camera:1.21.11
  local rootfs=$data/camera/rootfs image=$data/camera/rootfs.squashfs camera_root
  mountpoint -q "$data" || die "Clungcraft needs the working disk"
  [[ ! -L $data && $(stat -c '%u:%a' "$data") =~ ^0:7[05][05]$ ]] || die "Unsafe working disk root"
  for dir in "$data/private" "$craft_root"; do
    [[ -d $dir && ! -L $dir && $(stat -c '%u:%a' "$dir") == 0:700 ]] || die "Expected a root-only directory at $dir"
  done
  for file in enabled "${craft_units[@]}"; do craft_input "$craft_root/$file" public; done
  check_craft_env worker
  check_craft_env gateway
  check_craft_env chat
  if craft_console_enabled; then
    grep -Fxq "RootImage=$image" "$craft_root/clungus-camera.service" &&
      grep -Fxq 'BindReadOnlyPaths=-/var/lib/clungus/camera/watch.py:/opt/clungcraft/camera/watch.py' "$craft_root/clungus-camera.service" &&
      [[ -f $data/camera/watch.py && ! -L $data/camera/watch.py && $(stat -c '%u:%g:%a' "$data/camera/watch.py") == 0:19054:640 ]] &&
      grep -q 'CLUNGCRAFT_CONSOLE_SOCKET' "$data/camera/watch.py" ||
      die "Minecraft console needs the updated camera script and image service"
  fi
  [[ -x $data/relaypool/bin/relaypool ]] || die "Clungcraft requires the local RelayPool installation"
  [[ -x $data/tools/bin/bun && -f $data/clungcraft/agents/local/temporal.ts &&
     -f $data/craft-runtime/dist/packages/runtime/src/clungcraft.js &&
     -f $data/craft-runtime/dist/packages/workflows/src/clungcraft-workflow.js &&
     -d $data/craft-runtime/node_modules ]] || die "Missing Clungcraft runtime, dependencies, adapter or Bun"
  [[ -s $data/camera/server.jar && -d $data/camera/game/assets && -d $data/camera/game/libraries &&
     -s $data/camera/game/versions/1.21.11/1.21.11.jar && -s $data/camera/game/versions/1.21.11/1.21.11.json &&
     -f $data/camera/state/server/eula.txt ]] && grep -qx 'eula=true' "$data/camera/state/server/eula.txt" ||
    die "Missing camera inputs or operator EULA decision"
  # Prefer the private camera filesystem on the VDI. A broken filesystem
  # or mismatched unit must not trigger a Docker load on a small guest root.
  camera_root=$(sed -E -n '/^\[Service\]$/,/^\[/ { /^[[:space:]]*Root(Directory|Image)[[:space:]]*=/p; }' "$craft_root/clungus-camera.service")
  if [[ -e $image || -L $image || -e $rootfs || -L $rootfs ]]; then
    [[ ! -L $data/camera && $(stat -c '%u:%a' "$data/camera") =~ ^0:7[05][05]$ ]] || die "Unsafe camera directory"
    if [[ -e $image || -L $image ]]; then
      [[ -f $image && ! -L $image && $(stat -c '%u:%g:%a' "$image") == 0:0:600 ]] ||
        die "Expected a root:root camera image with mode 0600"
      [[ $(head -c 4 "$image") == hsqs ]] || die "Invalid camera SquashFS header"
      [[ $camera_root == "RootImage=$image" ]] || die "Expected RootImage=$image in the camera service"
      return 0
    fi
    [[ -d $rootfs && ! -L $rootfs && $(stat -c '%u:%a' "$rootfs") == 0:755 ]] ||
      die "Unsafe camera rootfs. Expected a root-owned directory with mode 0755."
    [[ -f $rootfs/bin/bash && -x $rootfs/bin/bash && -f $rootfs/opt/clungcraft/camera/watch.py ]] ||
      die "Incomplete camera rootfs"
    [[ $camera_root == "RootDirectory=$rootfs" ]] || die "Expected RootDirectory=$rootfs in the camera service"
    return 0
  fi
  [[ -z $camera_root ]] || die "Missing camera filesystem for the systemd service"
  craft_input "$craft_root/camera.id" public
  craft_input "$craft_root/camera.tar.gz" public
  id=$(<"$craft_root/camera.id")
  [[ $id =~ ^sha256:[0-9a-f]{64}$ ]] || die "Invalid camera image ID"
  if [[ $(docker image inspect --format '{{.Id}}' "$tag" 2>/dev/null) != "$id" ]]; then
    docker image load --input "$craft_root/camera.tar.gz"
    [[ $(docker image inspect --format '{{.Id}}' "$tag") == "$id" ]] || die "Camera image ID mismatch"
  fi
}

craft_user() {
  if craft_console_enabled; then
    if ! getent group clungcraft-console >/dev/null; then
      groupadd --system --gid 19055 clungcraft-console
    fi
    [[ $(getent group clungcraft-console) == clungcraft-console:*:19055: ]] ||
      die "Unexpected Minecraft console group or members"
  fi
  if ! getent group clungus-camera >/dev/null; then
    groupadd --system --gid 19054 clungus-camera
  fi
  if ! id clungus-camera >/dev/null 2>&1; then
    useradd --system --uid 19054 --gid clungus-camera --home-dir /tmp/camera --no-create-home --shell /sbin/nologin clungus-camera
  fi
  [[ $(id -u clungus-camera) == 19054 && $(id -g clungus-camera) == 19054 ]] ||
    die "Clungcraft camera service account mismatch"
}

configure_craft() {
  local unit dropin=$units/clungus-gateway.service.d/clungcraft.conf
  local console=$units/clungus-camera.service.d/console.conf
  [[ -x $release/bin/node && -f $units/clungus-temporal.service && -f $units/clungus-relaypool.service ]] ||
    die "Provision Clungus with local Temporal and RelayPool first"
  craft_input "$data/private/relaypool.env"
  # Small guests share memory with Discord and Temporal. Keep cold pages in
  # compressed RAM without writing swap to either the VDI or the OS disk.
  local zram=/etc/systemd/zram-generator.conf.d/90-clungcraft.conf
  if [[ -e $craft_root/compact-swap && -x /usr/lib/systemd/system-generators/zram-generator ]] &&
     (( $(awk '/^MemTotal:/ {print $2}' /proc/meminfo) < 5242880 )) &&
     [[ ! -f /etc/systemd/zram-generator.conf && ! -e /dev/zram0 && $(wc -l </proc/swaps) == 1 ]]; then
    craft_input "$craft_root/compact-swap"
    install -d -m 0755 /etc/systemd/zram-generator.conf.d
    printf '[zram0]\nzram-size = min(ram / 2, 1536)\n' > "$zram"
    systemctl daemon-reload
    systemctl start dev-zram0.swap
  fi
  [[ $(<"$data/private/relaypool.env") =~ ^RELAYPOOL_API_KEY=[^[:space:]]+$ ]] || die "Expected only a RelayPool key"
  for unit in "${craft_units[@]}"; do
    install -m 0644 "$craft_root/$unit" "$units/$unit"
  done
  if [[ -f $craft_root/chat.env ]]; then
    install -d -m 0755 "$units/clungus-worker.service.d"
    printf '[Service]\nEnvironmentFile=-%s/chat.env\n' "$craft_root" >"$units/clungus-worker.service.d/clungcraft.conf"
  else
    rm -f -- "$units/clungus-worker.service.d/clungcraft.conf"
  fi
  if [[ -f $craft_root/gateway.env ]]; then
    install -d -m 0755 "$units/clungus-gateway.service.d"
    printf '[Service]\nEnvironmentFile=-%s/gateway.env\n' "$craft_root" >"$dropin"
  else
    rm -f -- "$dropin"
  fi
  if craft_console_enabled; then
    # The gateway has a dynamic UID. Share only the console socket, never
    # the camera's state directory, server files or the worker's account.
    echo 'SupplementaryGroups=clungcraft-console' >>"$dropin"
    install -d -m 0755 "$units/clungus-camera.service.d"
    cat >"$console" <<'EOF'
[Service]
RuntimeDirectory=clungcraft-console
RuntimeDirectoryMode=0755
SupplementaryGroups=clungcraft-console
Environment=CLUNGCRAFT_CONSOLE_SOCKET=/run/clungcraft-console/server.sock
Environment=CLUNGCRAFT_CONSOLE_GID=19055
EOF
  else
    rm -f -- "$console"
  fi
  systemctl daemon-reload
  systemctl enable "${craft_units[@]}"
}

verify_craft() {
  local pid
  mountpoint -q "$data" || return 1
  if craft_console_enabled; then
    [[ -S /run/clungcraft-console/server.sock &&
       $(stat -c '%u:%g:%a' /run/clungcraft-console/server.sock) == 19054:19055:660 ]] || return 1
  fi
  for unit in "${craft_units[@]}"; do
    systemctl is-enabled --quiet "$unit" && systemctl is-active --quiet "$unit" || return 1
  done
  pid=$(systemctl show clungus-craft-worker.service -p MainPID --value)
  [[ $pid =~ ^[1-9][0-9]*$ ]] || return 1
  # A paused mission can have no connected bot. Require the private game
  # server and this worker's pollers without starting a mission or waking a model.
  (
    cd "$data/craft-runtime" || exit 1
    runuser -u clungus -- env MAINPID="$pid" "$release/bin/node" --input-type=module -e '
      import {Connection} from "@temporalio/client";
      import {hostname} from "node:os";
      const state=await (await fetch("http://127.0.0.1:8766/health", {signal:AbortSignal.timeout(3000)})).json();
      if (!state.ready || state.bot !== "Clungus") throw Error("Minecraft is still starting");
      const conn=await Connection.connect({address:"127.0.0.1:7233", connectTimeout:"10s"});
      try {
        for (const taskQueueType of [1,2]) {
          const {pollers}=await conn.withDeadline(Date.now()+10000,()=>conn.workflowService.describeTaskQueue({
            namespace:"default", taskQueue:{name:"clungcraft-clungus"}, taskQueueType
          }));
          if (!pollers?.some(p=>p.identity===process.env.MAINPID+"@"+hostname())) throw Error("Craft queue has no current poller");
        }
        console.log("Clungcraft worker and Minecraft ready. Camera:",state.status);
      } finally {await conn.close()}
    '
  )
}

wait_craft() {
  for ((i=0; i<90; i++)); do
    if verify_craft >/dev/null 2>&1; then echo "Clungcraft worker and Minecraft ready"; return; fi
    sleep 2
  done
  verify_craft || die "Clungcraft readiness failed. Inspect the three service journals."
}

# systemd invokes these branches directly. Each container has one owner.
start_container() {
  mountpoint -q "$data" || die "Working disk unavailable"
  local role=$1
  local args=(run --rm --name "clungus-$role")
  case $role in
    postgres) exec docker "${args[@]}" -p 127.0.0.1:5432:5432 \
      -v "$data/postgres:/var/lib/postgresql/data" \
      -v "$data/private/pg-password:/run/secrets/pg-password:ro" \
      -e POSTGRES_USER=clungus -e POSTGRES_DB=clungus \
      -e POSTGRES_PASSWORD_FILE=/run/secrets/pg-password "$pg_image" ;;
    temporal) exec docker "${args[@]}" --network host --user 19052:19052 -e USER=clungus-temporal \
      -v "$data/temporal:/clungus" "$temporal_image" server start-dev \
      --ip 127.0.0.1 --db-filename /clungus/temporal.sqlite ;;
    *) die "Unknown container" ;;
  esac
}

ready() {
  case $1 in
    postgres) docker exec clungus-postgres psql -h /var/run/postgresql -U clungus -d clungus -Atqc 'SELECT 1' | grep -qx 1 ;;
    temporal) docker exec clungus-temporal temporal operator namespace describe --namespace default >/dev/null ;;
    tailscale) "$ts" status --json | grep '"BackendState"' >/dev/null ;;
    gateway) journalctl --quiet --no-pager "_SYSTEMD_INVOCATION_ID=$INVOCATION_ID" -o cat | grep -Fx 'Discord gateway ready' >/dev/null ;;
    worker)
      # ExecStartPost runs as root, including when the service's working directory
      # holds a candidate. Resolve imports exclusively from the operator release.
      cd "$release" || return 1
      # SDK default identity is PID@hostname. A stale poller from an old worker cannot satisfy this check.
      if [[ -z ${MAINPID:-} ]]; then
        MAINPID=$(systemctl show -p MainPID --value clungus-worker.service)
        export MAINPID
      fi
      "$release/bin/node" --input-type=module -e '
        import {Connection} from "@temporalio/client";
        import {hostname} from "node:os";
        const conn = await Connection.connect({ address:process.env.TEMPORAL_ADDRESS, connectTimeout:"4s" });
        try {
          const ns = process.env.TEMPORAL_NAMESPACE || "default";
          for (const q of ["clungus-chat","clungus-jobs"]) for (const type of [1,2]) {
            const r = await conn.workflowService.describeTaskQueue({ namespace:ns, taskQueue:{name:q}, taskQueueType:type });
            if (!r.pollers?.some(p => p.identity === process.env.MAINPID+"@"+hostname())) process.exitCode = 1;
          }
        } finally { await conn.close() }
      ' ;;
    *) return 1 ;;
  esac
}

wait_ready() {
  for ((i=0;i<60;i++)); do
    if ready "$1" >/dev/null 2>&1; then return; fi
    sleep 1
  done
  die "Readiness check failed for $1. Inspect journalctl -u clungus-$1."
}

prepare_release() (
  set -e
  local dir=$destination
  if [[ ! -d $destination ]]; then
    dir=$(mktemp -d /opt/clungus/releases/.incomplete.XXXXXXXX)
    trap 'rm -rf -- "$dir"' EXIT
    chmod 0755 "$dir"
    tar -xzf "$stage/runtime.tar.gz" --no-same-owner -C "$dir"
    chmod -R a+rX "$dir"
  fi
  cd "$dir"
  [[ -r dist/packages/runtime/src/worker.js && -r dist/packages/runtime/src/gateway.js ]] || die "Release entry points missing"
  [[ $(bin/node -v) == "$(cat NODE_VERSION)" ]] || die "Node ABI/version mismatch"
  bin/node --input-type=module -e '
    import {DatabaseSync} from "node:sqlite";
    import {Runtime} from "@temporalio/worker";
    import "pg"; import "discord.js";
    new DatabaseSync(":memory:").close(); await Runtime.instance().shutdown();
  '
  if [[ $dir != "$destination" ]]; then mv -T "$dir" "$destination"; trap - EXIT; fi
)

switch_release() {
  local tmp
  tmp=$(mktemp -d /opt/clungus/.switch.XXXXXXXX)
  ln -s "$1" "$tmp/current"
  mv -Tf "$tmp/current" "$release"
  rmdir "$tmp"
}

role_at_release() {
  local unit="clungus-$1.service" pid
  systemctl is-active --quiet "$unit" || return 1
  pid=$(systemctl show --property=MainPID --value "$unit") || return 1
  [[ $pid =~ ^[1-9][0-9]*$ && $(readlink -f "/proc/$pid/exe") == "$2/bin/node" ]]
}

roll_roles() {
  local target=$1 role unit
  shift
  for role in "$@"; do
    role_at_release "$role" "$target" && continue
    unit="clungus-$role.service"
    systemctl reset-failed "$unit" || return 1
    # Restart this member only. The target owns the other already-running services.
    systemctl --job-mode=ignore-dependencies restart "$unit" || return 1
    role_at_release "$role" "$target" || return 1
  done
}

install_runtime_tools() {
  local tools=/opt/clungus/tools src=$release/infra/runtime
  [[ -f $src/install-checkout.sh ]] || return 0
  install -m 0755 "$src/clungus-promote" "$tools/clungus-promote"
  install -m 0644 "$src/clungus-promote.mjs" "$tools/clungus-promote.mjs"
  install -d -m 0700 -o core -g core "$data/operator-candidates"
  install -d -m 0755 "$data/operator-runtime-status"
  # Allow plain journal queries for these roles only. No pager, wildcards or
  # inherited journalctl options, and never execute a guest checkout as root.
  local policy role
  policy=$(mktemp /etc/sudoers.d/.clungus-logs.XXXXXXXX)
  for role in worker gateway; do
    printf 'clungus ALL=(root) NOPASSWD:NOSETENV: /usr/bin/journalctl --no-pager -u clungus-%s.service\n' "$role"
  done >"$policy"
  chmod 0440 "$policy"
  visudo -cf "$policy" >/dev/null
  mv -Tf "$policy" /etc/sudoers.d/clungus-logs
  bash "$src/install-checkout.sh"
  # Directory-only .gitignore rules do not cover the managed dependency symlink.
  runuser -u clungus -- bash -ec '
    cd /var/lib/clungus/workspace/clungus
    exclude=$(git rev-parse --git-path info/exclude)
    grep -qxF /node_modules "$exclude" || printf "\n/node_modules\n" >>"$exclude"
  '
  "$tools/clungus-promote" --under-provision-lock reconcile "$sha"
}

promote_runtime() {
  local previous="/opt/clungus/releases/$1" marker=/opt/clungus/.runtime-promotion
  local current required role token="$1 $sha" roles=(worker) rollback=(worker)
  [[ $(blkid -s UUID -o value "$disk") == "$uuid" && $(findmnt -n -o UUID --mountpoint "$data") == "$uuid" ]] || die "Wrong mounted working filesystem"
  [[ $(findmnt -n -o MAJ:MIN --mountpoint "$data" | xargs) == "$(lsblk -dn -o MAJ:MIN "$disk" | xargs)" ]] || die "Wrong mounted working device"
  current=$(readlink -f "$release")
  [[ -d $previous && ( $current == "$previous" || $current == "$destination" ) ]] || die "Manifest disagrees with current runtime"
  required=$(systemctl show --property=Requires --value clungus.target)
  [[ " $required " == *" clungus-worker.service "* ]] || die "Target does not own the worker"
  if [[ " $required " == *" clungus-gateway.service "* ]]; then roles+=(gateway); rollback=(gateway worker); fi
  if [[ -f $marker ]]; then
    [[ $(cat "$marker") == "$token" ]] || die "Finish the interrupted runtime promotion before selecting another release"
  else
    for role in "${roles[@]}"; do role_at_release "$role" "$current" || die "Current $role is unhealthy or runs an unexpected release"; done
  fi
  prepare_release
  if [[ $current == "$destination" && ! -f $marker ]]; then return; fi
  printf '%s\n' "$token" >"$marker.new"
  mv -T "$marker.new" "$marker"
  if [[ -x /opt/clungus/tools/clungus-promote && $current == "$previous" ]]; then
    /opt/clungus/tools/clungus-promote --under-provision-lock suspend "$1"
  fi
  switch_release "$destination"
  if roll_roles "$destination" "${roles[@]}"; then
    rm -- "$marker"
    echo "Runtime $sha ready."
  else
    switch_release "$previous"
    if roll_roles "$previous" "${rollback[@]}"; then
      if [[ -x /opt/clungus/tools/clungus-promote ]]; then
        /opt/clungus/tools/clungus-promote --under-provision-lock reconcile "$1"
      fi
      rm -- "$marker"
      die "Runtime readiness failed. Previous release restored and ready."
    fi
    die "Rollback readiness failed. Inspect unit journals and retry the same deployment."
  fi
}

# Allow the offline tests to exercise provisioning helpers with temporary paths.
[[ ${BASH_SOURCE[0]} == "$0" ]] || return 0
case ${1:-} in
  relaypool) configure_relaypool; exit ;;
  craft-user) craft_user; exit ;;
  craft-check) verify_craft; exit ;;
  craft)
    [[ $EUID == 0 ]] || die "Run guest.sh craft as root in the guest"
    exec 9>/run/clungus-provision.lock
    flock -n 9 || die "Another provisioning operation is active"
    prepare_craft
    craft_user
    configure_craft
    systemctl restart "${craft_units[@]}"
    wait_craft
    echo "Clungcraft configured. Restart the gateway and chat worker separately for changed channel settings."
    exit ;;
  container) start_container "$2" ;;
  probe) wait_ready "$2"; exit ;;
  dns)
    # Flatcar's default resolver file lists upstream servers directly. The
    # resolved stub is needed for libc/Node to honor per-link routing domains.
    if [[ $(readlink -f /etc/resolv.conf) == /run/systemd/resolve/resolv.conf ]]; then
      [[ -f /run/systemd/resolve/stub-resolv.conf ]] || die "Resolved DNS stub unavailable"
      ln -sfnT /run/systemd/resolve/stub-resolv.conf /etc/resolv.conf
    fi
    # VBox NAT can copy the host's tailnet search suffix into the guest's
    # DHCP lease. That more specific suffix sends MagicDNS queries to eth0.
    dropin=/etc/systemd/network/zz-default.network.d/50-clungus-dns.conf
    install -d -m 0755 "$(dirname "$dropin")"
    printf '[DHCPv4]\nUseDomains=no\n[DHCPv6]\nUseDomains=no\n[IPv6AcceptRA]\nUseDomains=no\n' >"$dropin.new"
    if ! cmp -s "$dropin.new" "$dropin"; then
      chmod 0644 "$dropin.new"
      mv -T "$dropin.new" "$dropin"
      networkctl reload
    else
      rm "$dropin.new"
    fi
    # The native daemon restores split DNS when tailscale0 is recreated.
    "$ts" set --accept-dns=true
    exit ;;
esac

[[ $EUID == 0 ]] || die "Run guest.sh as root in the guest"
mode=${1:-}
uuid=${2:-}
[[ $uuid =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]] || die "Invalid expected working filesystem UUID"
[[ $mode == stop || $mode == initialize || $mode == reuse || $mode == runtime ]] || die "Expected initialize, reuse, runtime or stop"
exec 9>/run/clungus-provision.lock
flock -n 9 || die "Another provisioning operation is active"
[[ -b $device ]] || die "Missing dedicated SATA disk with serial CLUNGUS-WORK"
disk=$(readlink -f "$device")
[[ $(lsblk -dn -o SERIAL "$disk" | xargs) == CLUNGUS-WORK ]] || die "Work disk serial mismatch"

stop_stack() {
  if [[ -e $units/clungus.target ]]; then systemctl stop clungus.target; fi
  # Initial enrollment can leave a container running before the target starts.
  for role in craft-overlay craft-worker camera gateway worker dns temporal postgres tailscale; do
    if [[ -e $units/clungus-$role.service ]]; then systemctl stop "clungus-$role.service"; fi
  done
  # Stop deployed user services too. System shutdown will also stop this manager.
  if systemctl is-active --quiet "user@$uid_clungus.service"; then systemctl stop "user@$uid_clungus.service"; fi
}

if [[ $mode == stop ]]; then
  [[ $(blkid -s UUID -o value "$disk") == "$uuid" ]] || die "Working disk UUID mismatch"
  stop_stack
  if mountpoint -q "$data"; then
    [[ $(findmnt -n -o UUID --mountpoint "$data") == "$uuid" ]] || die "Unexpected mount"
    sync -f "$data"
    systemctl stop var-lib-clungus.mount
  fi
  exit
fi

sha=${3:-}
[[ $sha =~ ^[0-9a-f]{64}$ ]] || die "Invalid runtime SHA-256"
destination=/opt/clungus/releases/$sha
if [[ $mode == runtime ]]; then
  [[ ${4:-} =~ ^[0-9a-f]{64}$ ]] || die "Invalid previous runtime SHA-256"
  stage=/home/core/clungus-runtime-stage
  echo "$sha  $stage/runtime.tar.gz" | sha256sum -c - >/dev/null
  promote_runtime "$4"
  install -D -m 0755 "$0" "$helper"
  install_runtime_tools
  exit
fi
cleanup_stage() { rm -f -- "$stage/worker.env" "$stage/gateway.env" "$stage/tailscale.authkey"; }
trap cleanup_stage EXIT
[[ -s $stage/worker.env && -f $stage/gateway.env ]] || die "Missing role environments"
echo "$sha  $stage/runtime.tar.gz" | sha256sum -c - >/dev/null
current_uuid=$(blkid -s UUID -o value "$disk" || true)
if [[ $current_uuid != "$uuid" ]]; then
  [[ $mode == initialize && -z $current_uuid ]] || die "Refusing unexpected filesystem"
  [[ $(lsblk -nr -o TYPE "$disk") == disk && -z $(lsblk -nr -o MOUNTPOINTS "$disk" | tr -d '[:space:]') ]] || die "Work disk is in use or partitioned"
  [[ -z $(wipefs --no-act --noheadings --output TYPE "$disk") ]] || die "Work disk already has signatures"
  mkfs.ext4 -L clungus-work -U "$uuid" "$disk"
fi
[[ $(blkid -s TYPE -o value "$disk") == ext4 ]] || die "Expected ext4"
[[ $(blkid -s UUID -o value "$disk") == "$uuid" ]] || die "UUID check failed"
if mountpoint -q "$data"; then
  [[ $(findmnt -n -o MAJ:MIN --mountpoint "$data" | xargs) == "$(lsblk -dn -o MAJ:MIN "$disk" | xargs)" ]] || die "Unexpected device mounted on $data"
fi
install -d -m 0755 "$data" "$cfg" "$units" /opt/clungus/releases
cat >"$units/var-lib-clungus.mount" <<EOF
[Unit]
Description=Clungus working disk
[Mount]
What=/dev/disk/by-uuid/$uuid
Where=$data
Type=ext4
Options=defaults
EOF
systemctl daemon-reload
systemctl start var-lib-clungus.mount
mountpoint -q "$data" || die "Mount failed"
[[ $(findmnt -n -o UUID --mountpoint "$data") == "$uuid" ]] || die "Mounted UUID mismatch"

# Extract and exercise native modules before taking down the running release.
prepare_release
systemctl start docker.service
cache_image "$temporal_image"
cache_image "$ts_image"
if ! has_setting DATABASE_URL "$stage/worker.env"; then cache_image "$pg_image"; fi
craft_enabled=0
if [[ -e $craft_root/enabled ]]; then
  if has_setting TEMPORAL_ADDRESS "$stage/worker.env"; then die "Clungcraft requires the guest's local Temporal"; fi
  prepare_craft
  craft_enabled=1
fi
stop_stack
install -D -m 0755 "$0" "$helper"
install -m 0600 "$stage/worker.env" "$cfg/worker.env"
install -m 0600 "$stage/gateway.env" "$cfg/gateway.env"
ln -sfnT "$destination" "$release"
if ! id clungus >/dev/null 2>&1; then
  useradd --system --user-group -u "$uid_clungus" --home-dir "$data/home" --no-create-home --shell /bin/bash clungus
fi
[[ $(id -u clungus) == "$uid_clungus" && $(getent passwd clungus | cut -d: -f6) == "$data/home" ]] || die "clungus account mismatch"
install -d -o clungus -g clungus -m 0700 "$data"/{home,workspace,state,identity}
install -d -o clungus -g clungus -m 0700 "$data/identity/memory"
if [[ ! -e $data/identity/persona.md ]]; then install -o clungus -g clungus -m 0600 /dev/null "$data/identity/persona.md"; fi
if [[ ! -e $data/identity/memory.md ]]; then install -o clungus -g clungus -m 0600 /dev/null "$data/identity/memory.md"; fi
install -d -m 0700 "$data"/{postgres,private,tailscale}
install -d -m 0700 -o 19052 -g 19052 "$data/temporal"
install -d -m 0755 "$data/config"
if [[ ! -e $data/config/inference.json ]]; then
  if [[ -f $stage/inference.json ]]; then
    install -m 0644 "$stage/inference.json" "$data/config/inference.new"
  else
    install -m 0644 "$release/config/inference.example.json" "$data/config/inference.new"
  fi
  (cd "$release" && CLUNGUS_INFERENCE_CONFIG="$data/config/inference.new" bin/node --input-type=module -e 'import {readPools} from "./dist/packages/harness/src/backends.js"; readPools()')
  mv -T "$data/config/inference.new" "$data/config/inference.json"
fi
install -d -m 0755 "$units/user@$uid_clungus.service.d"
printf '[Unit]\nRequiresMountsFor=%s\n' "$data" >"$units/user@$uid_clungus.service.d/clungus.conf"

unit_container() {
  local role=$1
  cat >"$units/clungus-$role.service" <<EOF
[Unit]
Description=Clungus $role
PartOf=clungus.target
Requires=docker.service
After=docker.service network-online.target
Wants=network-online.target
RequiresMountsFor=$data
[Service]
ExecStartPre=-/usr/bin/docker rm clungus-$role
ExecStart=$helper container $role
ExecStartPost=$helper probe $role
ExecStop=/usr/bin/docker stop -t 45 clungus-$role
Restart=on-failure
RestartSec=3
TimeoutStartSec=150
TimeoutStopSec=60
EOF
}
# Run on Flatcar so Tailscale SSH can use the guest's accounts and shell.
if [[ ! -x $ts || ! -x ${ts}d || $(cat "$ts.image" 2>/dev/null) != "$ts_image" ]]; then
  for binary in tailscale tailscaled; do
    target=/opt/clungus/tools/$binary
    docker run --rm --entrypoint /bin/cat "$ts_image" "/usr/local/bin/$binary" >"$target.new"
    chmod 0755 "$target.new"
    "$target.new" --version >/dev/null
    mv -T "$target.new" "$target"
  done
  echo "$ts_image" >"$ts.image"
fi
cat >"$units/clungus-tailscale.service" <<EOF
[Unit]
Description=Clungus Tailscale
PartOf=clungus.target
Wants=network-online.target
After=network-online.target
RequiresMountsFor=$data
[Service]
RuntimeDirectory=tailscale
ExecStart=${ts}d --state=$data/tailscale/tailscaled.state --statedir=$data/tailscale
ExecStartPost=$helper probe tailscale
Restart=on-failure
RestartSec=3
EOF
requires="clungus-tailscale.service"
cat >"$cfg/local.env" <<EOF
CLUNGUS_WORKSPACE=$data/workspace
CLUNGUS_STATE_DIR=$data/state
CLUNGUS_PERSONA_FILE=$data/identity/persona.md
CLUNGUS_INFERENCE_CONFIG=$data/config/inference.json
EOF
if ! has_setting DATABASE_URL "$cfg/worker.env"; then
  if [[ ! -s $data/private/pg-password ]]; then
    od -An -N32 -tx1 /dev/urandom | tr -d ' \n' >"$data/private/password.new"
    mv "$data/private/password.new" "$data/private/pg-password"
  fi
  # postgres entrypoint re-execs under its image UID for database initialization.
  chown 999:999 "$data/private/pg-password"
  chmod 0400 "$data/private/pg-password"
  printf 'DATABASE_URL=postgresql://clungus:%s@127.0.0.1:5432/clungus\n' "$(cat "$data/private/pg-password")" >>"$cfg/local.env"
  unit_container postgres
  requires+=" clungus-postgres.service"
fi
if ! has_setting TEMPORAL_ADDRESS "$cfg/worker.env"; then
  printf 'TEMPORAL_ADDRESS=127.0.0.1:7233\n' >>"$cfg/local.env"
  unit_container temporal
  requires+=" clungus-temporal.service"
fi
install -d -m 0755 /opt/clungus/tools
if [[ ! -x /opt/clungus/tools/temporal || $(cat /opt/clungus/tools/temporal.image 2>/dev/null) != "$temporal_image" ]]; then
  docker run --rm --entrypoint /bin/cat "$temporal_image" /usr/local/bin/temporal >/opt/clungus/tools/temporal.new
  chmod 0755 /opt/clungus/tools/temporal.new
  /opt/clungus/tools/temporal.new --version
  mv -T /opt/clungus/tools/temporal.new /opt/clungus/tools/temporal
  echo "$temporal_image" >/opt/clungus/tools/temporal.image
fi
cat >"$units/clungus-dns.service" <<EOF
[Unit]
Description=Resolve tailnet names using MagicDNS
PartOf=clungus.target clungus-tailscale.service
Requires=clungus-tailscale.service systemd-resolved.service
After=clungus-tailscale.service systemd-resolved.service
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=$helper dns
EOF
requires+=" clungus-dns.service"
roles=worker
if has_setting DISCORD_TOKEN "$cfg/gateway.env"; then roles+=" gateway"; fi
apps=""
for role in $roles; do
  if [[ $role == worker ]]; then
    service_user="User=clungus
Group=clungus
Environment=HOME=$data/home
Environment=XDG_RUNTIME_DIR=/run/user/$uid_clungus"
  else
    service_user="User=clungus-gateway
DynamicUser=yes
RuntimeDirectory=clungus-dashboard
RuntimeDirectoryMode=0700
EnvironmentFile=-$cfg/dashboard.env
EnvironmentFile=-$data/private/apps-tunnel/dashboard-access.env
EnvironmentFile=-$data/private/apps-tunnel/dashboard-invite.env"
  fi
  cat >"$units/clungus-$role.service" <<EOF
[Unit]
Description=Clungus $role
PartOf=clungus.target
Requires=$requires user@$uid_clungus.service
After=$requires user@$uid_clungus.service
RequiresMountsFor=$data
[Service]
$service_user
WorkingDirectory=$release
Environment=PATH=$release/bin:/opt/clungus/tools:/usr/local/bin:/usr/bin:/bin
EnvironmentFile=$cfg/$role.env
EnvironmentFile=$cfg/local.env
ExecStart=$release/bin/node dist/packages/runtime/src/$role.js
ExecStartPost=+$helper probe $role
Restart=on-failure
RestartSec=5
TimeoutStartSec=150
TimeoutStopSec=90
EOF
  apps+=" clungus-$role.service"
done
cat >"$units/clungus.target" <<EOF
[Unit]
Description=Clungus services
Requires=$apps
After=$apps
[Install]
WantedBy=multi-user.target
EOF
if [[ $roles == *gateway* ]]; then
  cat >"$units/clungus-dashboard-health.service" <<'EOF'
[Unit]
Description=Snapshot Clungus system service health
[Service]
Type=oneshot
RuntimeDirectory=clungus-dashboard-health
RuntimeDirectoryMode=0755
RuntimeDirectoryPreserve=yes
ExecStart=/usr/bin/bash -ec '/usr/bin/systemctl show -p Id,LoadState,ActiveState,SubState clungus-gateway.service clungus-worker.service clungus-temporal.service clungus-postgres.service clungus-tailscale.service clungus-relaypool.service clungus-app-router.service clungus-app-tunnel.service > /run/clungus-dashboard-health/services.tmp || test -s /run/clungus-dashboard-health/services.tmp; /usr/bin/mv -f /run/clungus-dashboard-health/services.tmp /run/clungus-dashboard-health/services'
EOF
  cat >"$units/clungus-dashboard-health.timer" <<'EOF'
[Unit]
Description=Refresh the Clungus service health snapshot
[Timer]
OnBootSec=5s
OnUnitActiveSec=10s
AccuracySec=1s
[Install]
WantedBy=timers.target
EOF
fi
systemctl daemon-reload
if [[ $roles == *gateway* ]]; then systemctl enable --now clungus-dashboard-health.timer; fi
systemctl start clungus-tailscale.service
ts_running() { "$ts" status --json | grep -E '"BackendState":[[:space:]]*"Running"' >/dev/null; }
if ! ts_running; then
  if [[ -s $stage/tailscale.authkey ]]; then
    "$ts" up --timeout=90s --auth-key="file:$stage/tailscale.authkey" --hostname=clungus --accept-dns=false --ssh || die "Tailscale enrollment failed. Check the enrollment key and rerun deployment."
  else
    echo "Open the Tailscale login URL when prompted. Provisioning waits up to five minutes."
    "$ts" up --timeout=5m --hostname=clungus --accept-dns=false --ssh || die "Tailscale enrollment is pending. Rerun deployment to resume."
  fi
fi
ts_running || die "Tailscale is offline. Check its status and rerun deployment."
"$ts" set --ssh
systemctl start clungus-dns.service
if [[ -x $data/relaypool/bin/relaypool ]]; then configure_relaypool; fi
if (( craft_enabled )); then craft_user; configure_craft; fi
loginctl enable-linger clungus
systemctl enable --now clungus.target
bash "$stage/install-apps.sh"
install_runtime_tools
for role in $roles; do systemctl is-active --quiet "clungus-$role.service" || die "$role did not become ready"; done
if (( craft_enabled )); then wait_craft; fi
echo "Clungus ready ($roles) on working disk $uuid with release $sha"
if ! (
  cd "$release" || exit 1
  bin/node --env-file="$cfg/worker.env" --env-file="$cfg/local.env" --input-type=module -e '
    import {readPools} from "./dist/packages/harness/src/backends.js";
    const pools = readPools();
    for (const entry of new Set([...pools.chat, ...pools.job])) {
      const url = new URL(entry.model.baseUrl);
      if (entry.provider !== "openai-compatible" || url.protocol !== "https:" || !url.hostname.endsWith(".ts.net")) continue;
      const key = entry.apiKeyEnv ? process.env[entry.apiKeyEnv] : undefined;
      if (entry.apiKeyEnv && !key) throw Error("Missing key for endpoint "+entry.id);
      const response = await fetch(url.href.replace(/\/$/, "") + "/models", {
        headers:key ? {Authorization:"Bearer "+key} : {}, signal:AbortSignal.timeout(12000)
      });
      if (!response.ok) throw Error(entry.id+" returned HTTP "+response.status);
      const models = (await response.json()).data;
      if (!Array.isArray(models) || !models.some(m => m.id === entry.model.id)) throw Error("Configured model unavailable on "+entry.id);
    }
  '
); then
  echo "Inference route check needs attention. The worker remains available for recovery." >&2
fi
