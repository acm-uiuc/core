#!/bin/sh
set -eu
root=$(CDPATH= cd -- "$(dirname "$0")" && pwd)
target="$root/build/browser"
cargo build --manifest-path "$root/Cargo.toml" --locked --release --lib \
  --no-default-features --target wasm32-unknown-unknown --target-dir "$target"
mkdir -p "$root/../ui/public/funding-vote"
cp "$target/wasm32-unknown-unknown/release/voting_engine.wasm" \
  "$root/../ui/public/funding-vote/voting_engine.wasm"
