#!/usr/bin/env bash
set -euo pipefail
dir=${1:?usage: fetch-embeddings.sh TARGET_DIRECTORY}
mkdir -p "$dir"
install -m 0644 "$(dirname "$0")/model2vec.LICENSE" "$dir/LICENSE"
url=https://huggingface.co/minishlab/potion-base-8M/resolve/bf8b056651a2c21b8d2565580b8569da283cab23
for spec in \
  'f65d0f325faadc1e121c319e2faa41170d3fa07d8c89abd48ca5358d9a223de2 model.safetensors' \
  'e67e803f624fb4d67dea1c730d06e1067e1b14d830e2c2202569e3ef0f70bb50 tokenizer.json'; do
  read -r hash name <<<"$spec"
  if echo "$hash  $dir/$name" | sha256sum -c --status 2>/dev/null; then continue; fi
  tmp=$(mktemp "$dir/.download.XXXXXX")
  trap 'rm -f "$tmp"' EXIT
  if [[ -n ${CLUNGUS_EMBEDDING_CACHE:-} && -f $CLUNGUS_EMBEDDING_CACHE/$name ]]; then
    cp "$CLUNGUS_EMBEDDING_CACHE/$name" "$tmp"
  else
    curl --fail --location --retry 3 --silent --show-error "$url/$name" -o "$tmp"
  fi
  echo "$hash  $tmp" | sha256sum -c --status
  chmod 0644 "$tmp"
  mv -f "$tmp" "$dir/$name"
done
