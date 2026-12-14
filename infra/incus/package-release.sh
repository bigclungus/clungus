#!/usr/bin/env bash
# Run on a Linux builder matching the guest architecture and distribution.
set -euo pipefail

if [[ $# != 2 || $(uname -s) != Linux ]]; then
  echo 'Usage on Linux: bash infra/incus/package-release.sh REVISION NEW_OUTPUT_DIRECTORY' >&2
  exit 2
fi

repo=$(git rev-parse --show-toplevel)
revision=$(git -C "$repo" rev-parse --verify --end-of-options "$1^{commit}")
mkdir -- "$2"
out=$(realpath "$2")
build=$(mktemp -d)
trap 'rm -rf -- "$build"' EXIT
git -C "$repo" archive "$revision" | tar -x -C "$build"
cd "$build"
expected_pnpm=$(node -p "require('./package.json').packageManager.split('@')[1]")
expected_node=$(cat .node-version)
if [[ $(node -p 'process.platform') != linux || $(node --version) != "v$expected_node" || $(pnpm --version) != "$expected_pnpm" ]]; then
  echo "Install Linux Node $expected_node and pnpm $expected_pnpm on this builder." >&2
  exit 1
fi

pnpm install --frozen-lockfile
pnpm build
bash infra/incus/fetch-embeddings.sh config/embeddings
mkdir -p bin
install -m 0755 "$(node -p 'process.execPath')" bin/node

# Retain the ability to package operator revisions predating self-deployment.
checkout=()
if [[ -f infra/runtime/install-checkout.sh ]]; then
  # Keep only the requested commit and its ancestors in the source bundle.
  git init --quiet --bare .source-git
  git --git-dir=.source-git fetch --quiet --no-tags "$repo" "$revision:refs/heads/operator-release"
  git --git-dir=.source-git bundle create "$build/source.bundle" refs/heads/operator-release
  pnpm_package=$(dirname "$(dirname "$(realpath "$(command -v pnpm)")")")
  if [[ ! -f $pnpm_package/bin/pnpm.mjs ]] || [[ $(node -p 'require(process.argv[1]).version' "$pnpm_package/package.json") != "$expected_pnpm" ]]; then
    # Corepack shims are host-specific. Ship the matching official CLI instead.
    mkdir .pnpm-cli
    npm pack --silent --pack-destination .pnpm-cli "pnpm@$expected_pnpm" >/dev/null
    tar -xzf ".pnpm-cli/pnpm-$expected_pnpm.tgz" -C .pnpm-cli
    pnpm_package=$build/.pnpm-cli/package
  fi
  mkdir -p lib/pnpm
  cp -a "$pnpm_package"/{bin,dist,package.json,LICENSE} lib/pnpm/
  [[ $(node lib/pnpm/bin/pnpm.mjs --version) == "$expected_pnpm" ]]
  ln -s ../lib/pnpm/bin/pnpm.mjs bin/pnpm
  checkout=(lib/pnpm source.bundle infra/runtime/clungus-runtime infra/runtime/install-checkout.sh
    infra/runtime/clungus-promote infra/runtime/clungus-promote.mjs infra/runtime/canary.mjs)
  if [[ -f infra/runtime/clungus-model ]]; then checkout+=(infra/runtime/clungus-model); fi
fi
# pnpm links must resolve inside the release when it moves to another host.
while IFS= read -r -d '' link; do
  target=$(readlink -- "$link")
  if [[ $target = /* || $(realpath -e -- "$link") != "$build/node_modules/"* ]]; then
    echo "Nonportable dependency link: $link" >&2
    exit 1
  fi
done < <(find node_modules -type l -print0)

printf '%s\n' "$revision" > REVISION
node --version > NODE_VERSION
test -f dist/packages/runtime/src/worker.js
test -f dist/packages/runtime/src/gateway.js
contents=(bin REVISION NODE_VERSION package.json pnpm-lock.yaml dist node_modules)
contents+=("${checkout[@]}")
contents+=(config/embeddings)
contents+=(README.md docs/virtualbox.md infra/apps/README.md)
if [[ -f config/inference.example.json ]]; then contents+=(config/inference.example.json); fi
tar -czf "$out/runtime.tar.gz" "${contents[@]}"
cp infra/incus/cloud-init.yaml "$out/cloud-init.yaml"
cp REVISION NODE_VERSION "$out/"
cd "$out"
sha256sum runtime.tar.gz cloud-init.yaml REVISION NODE_VERSION > SHA256SUMS
