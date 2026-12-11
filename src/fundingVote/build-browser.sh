#!/bin/sh
set -eu
root=$(CDPATH= cd -- "$(dirname "$0")" && pwd)
assets="$root/../ui/public/funding-vote"
if [ "${1:-}" = "--if-missing" ]; then
  if [ -s "$assets/voting_engine_v2.wasm" ]; then
    exit 0
  fi
  rustup target add wasm32-unknown-unknown
fi

target="$root/build/browser"
cargo build --manifest-path "$root/Cargo.toml" --locked --release --lib \
  --no-default-features --target wasm32-unknown-unknown --target-dir "$target"
mkdir -p "$assets"
cp "$target/wasm32-unknown-unknown/release/voting_engine.wasm" "$assets/voting_engine_v2.wasm"
# Pages opened before deployment can still request the original path.
cp "$assets/voting_engine_v2.wasm" "$assets/voting_engine.wasm"
