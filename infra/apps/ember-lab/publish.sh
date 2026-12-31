#!/bin/bash
# Run on the relay VM. The app itself cannot make outbound connections.
set -euo pipefail
cd "$(dirname "$0")"
umask 077
dir=/var/lib/clungus/apps/data/ember-lab
mkdir -p "$dir"
stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT
cp start app-index.json *.mjs package.json pnpm-lock.yaml "$stage"
cd "$stage"
pnpm --ignore-workspace install --frozen-lockfile --ignore-scripts --prod
node --test *.test.mjs
rm -- *.test.mjs
curl --fail --silent --show-error --max-time 20 --proto '=https' \
  https://auth.jxh.io/.well-known/jwks.json -o "$dir/.jwks.new"
node --input-type=module - "$dir/.jwks.new" <<'JS'
import {readFileSync,writeFileSync} from 'node:fs'
import {createPublicKey} from 'node:crypto'
const file=process.argv[2]
const keys=JSON.parse(readFileSync(file)).keys.filter(k => k.kty==='RSA' &&
  (!k.use || k.use==='sig') && (!k.alg || k.alg==='RS256') && !k.d && k.n && k.e)
if(!keys.length) throw Error('No signing keys')
for (const key of keys) createPublicKey({key, format:'jwk'})
writeFileSync(file,JSON.stringify({keys}))
JS
mv -f -- "$dir/.jwks.new" "$dir/jwks.json"
clungus-app publish ember-lab "$stage"
clungus-app status ember-lab
