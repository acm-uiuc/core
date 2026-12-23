#!/bin/sh
set -eu
root=$(CDPATH= cd -- "$(dirname "$0")" && pwd)
assets="$root/../ui/public/funding-vote"
target="$root/build/browser"

if [ "${1:-}" = "--if-missing" ]; then
  if [ -s "$assets/voting_engine_v2.wasm" ]; then
    node "$root/build-browser-assets.mjs" --reuse
    exit 0
  fi
  rustup target add wasm32-unknown-unknown
fi

cargo build --manifest-path "$root/Cargo.toml" --locked --release --lib \
  --no-default-features --target wasm32-unknown-unknown --target-dir "$target"
node "$root/build-browser-assets.mjs"
