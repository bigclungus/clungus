#!/usr/bin/env bash
# Run as an ordinary Linux user with the release's Node and pnpm in PATH.
set -euo pipefail
project=$(git rev-parse --show-toplevel)
cli="$project/infra/runtime/clungus-runtime"
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
export CLUNGUS_RUNTIME_BASE="$work/$(printf '1%.0s' {1..64})"
export CLUNGUS_RUNTIME_DATA=$work/data
base=$CLUNGUS_RUNTIME_BASE
data=$CLUNGUS_RUNTIME_DATA
export HOME=$work/home
mkdir -p "$base/bin" "$base/node_modules" "$data/runtime-inbox" "$data/operator-runtime-status" "$work/source" "$HOME"
ln -s "$(command -v node)" "$base/bin/node"
ln -s "$(realpath "$(command -v pnpm)")" "$base/bin/pnpm"
git init -q -b operator-release "$work/source"
cd "$work/source"
git config user.name Fixture
git config user.email fixture@localhost
printf '{"name":"demo","version":"1.0.0","type":"module","packageManager":"pnpm@%s","scripts":{"build":"bash build.sh"}}\n' "$(pnpm --version)" >package.json
node -p 'process.versions.node' >.node-version
printf 'node_modules/\ndist/\n' >.gitignore
cat >build.sh <<'BUILD'
set -eu
mkdir -p dist/packages/runtime/src
cp message dist/packages/runtime/src/worker.js
cp message dist/packages/runtime/src/gateway.js
BUILD
echo 'export default 1' >message
pnpm install --lockfile-only
git add .
git commit -qm fixture
git rev-parse HEAD >"$base/REVISION"
git bundle create "$base/source.bundle" refs/heads/operator-release
bash "$cli" init-checkout
repo="$data/workspace/clungus"
cd "$repo"
echo 'export default 2' >message
bash "$cli" init-checkout
grep -Fx 'export default 2' message
bash "$cli" request
read -r rev digest operator id <"$data/runtime-inbox/request"
[[ $rev == "$(cat "$base/REVISION")" && $id =~ ^[a-f0-9]{32}$ && $operator == "${base##*/}" ]]
tar -xOf "$data/runtime-inbox/$digest.tar" dist/packages/runtime/src/worker.js | grep -Fx 'export default 1'
bash "$cli" request | grep -F "Already requested $id"
git add message && git commit -qm 'change fixture'
if bash "$cli" request; then echo 'Overwrote pending request' >&2; exit 1; fi
read -r _ _ _ still <"$data/runtime-inbox/request"
[[ $still == "$id" ]]
printf '%s %s accepted\n' "$id" "$rev" >"$data/operator-runtime-status/result"
bash "$cli" request
read -r rev digest _ next <"$data/runtime-inbox/request"
[[ $rev == "$(git rev-parse HEAD)" && $next != "$id" ]]
tar -xOf "$data/runtime-inbox/$digest.tar" dist/packages/runtime/src/worker.js | grep -Fx 'export default 2'

# Exercise a frozen, changed dependency graph without requiring a registry.
mkdir -p "$work/package"
printf '{"name":"tiny-fixture","version":"1.0.0","main":"index.js"}' >"$work/package/package.json"
echo 'module.exports = 7' >"$work/package/index.js"
tar -czf tiny-fixture.tgz -C "$work" package
node -e 'const fs=require("node:fs"); const p=require("./package.json"); p.dependencies={"tiny-fixture":"file:tiny-fixture.tgz"};fs.writeFileSync("package.json",JSON.stringify(p));'
pnpm install --lockfile-only
git add package.json pnpm-lock.yaml tiny-fixture.tgz && git commit -qm dependencies
bash "$cli" build HEAD "$work/vendor.tar"
tar -xOf "$work/vendor.tar" dist/node_modules/tiny-fixture/index.js | grep -Fx 'module.exports = 7'
echo 'Checkout initialization, dirty work preservation, committed builds, pending request serialization, and vendored dependency passed.'
