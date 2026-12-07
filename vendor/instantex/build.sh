#!/usr/bin/env bash
# Builds InstanTeX, MyLeaf's TeX engine (ADR 0017), at a pinned commit.
#
# Usage: vendor/instantex/build.sh [output-dir]   (default: vendor/instantex/build)
#
# Requires git and a Rust toolchain (cargo); see vendor/instantex/README.md.
set -euo pipefail

UPSTREAM=https://github.com/liu-bodong/instantex.git
COMMIT=75b08b61ceb947d66ea26380852dff78f181753d

here="$(cd "$(dirname "$0")" && pwd)"
out="${1:-$here/build}"
src="$out/src"

if [ ! -d "$src/.git" ]; then
  git clone --quiet "$UPSTREAM" "$src"
fi
git -C "$src" fetch --quiet origin "$COMMIT"
git -C "$src" checkout --quiet --force "$COMMIT"

cargo build --quiet --release --locked --manifest-path "$src/Cargo.toml"
mkdir -p "$out/bin"
# Copy then rename, so a binary in use by a running compile can be replaced.
cp "$src/target/release/instantex" "$out/bin/.instantex.new"
mv -f "$out/bin/.instantex.new" "$out/bin/instantex"
