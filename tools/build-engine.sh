#!/usr/bin/env bash
# Builds the OPTIMUS Rust engine to WebAssembly and drops the JS glue into
# the frontend's asset folder.
#
#   ./tools/build-engine.sh          # release (default)
#   ./tools/build-engine.sh debug    # unoptimised, easier to debug
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENGINE="$ROOT/engine"
OUT="$ROOT/assets/wasm"
PROFILE="${1:-release}"

export PATH="/usr/bin:$HOME/.cargo/bin:$PATH"

if ! command -v wasm-bindgen >/dev/null 2>&1; then
  echo "wasm-bindgen CLI tidak ditemukan." >&2
  echo "Install dengan: cargo install wasm-bindgen-cli --version 0.2.130 --locked" >&2
  exit 1
fi

# wasm-bindgen CLI versi harus persis sama dengan crate wasm-bindgen.
CRATE_VERSION="$(grep -A2 '^\[target' "$ENGINE/Cargo.toml" | grep -o '=0\.2\.[0-9]*' | head -1 | tr -d '=')"
CLI_VERSION="$(wasm-bindgen --version | awk '{print $2}')"
if [ "${CRATE_VERSION:-}" != "$CLI_VERSION" ]; then
  echo "Ketidakcocokan versi: crate=$CRATE_VERSION cli=$CLI_VERSION" >&2
  exit 1
fi

echo "==> cargo build --target wasm32-unknown-unknown --$PROFILE"
if [ "$PROFILE" = "release" ]; then
  (cd "$ROOT" && cargo build -p optimus-engine --target wasm32-unknown-unknown --release --locked 2>/dev/null \
    || cargo build -p optimus-engine --target wasm32-unknown-unknown --release)
  WASM="$ROOT/target/wasm32-unknown-unknown/release/optimus_engine.wasm"
else
  (cd "$ROOT" && cargo build -p optimus-engine --target wasm32-unknown-unknown)
  WASM="$ROOT/target/wasm32-unknown-unknown/debug/optimus_engine.wasm"
fi

[ -f "$WASM" ] || { echo "WASM tidak dihasilkan: $WASM" >&2; exit 1; }

echo "==> wasm-bindgen -> $OUT"
rm -rf "$OUT"
mkdir -p "$OUT"
wasm-bindgen "$WASM" --target web --no-typescript --out-dir "$OUT" --out-name optimus_engine

# Drop the source map references; the app ships without them.
find "$OUT" -name '*.map' -delete

SIZE_WASM=$(stat -c%s "$OUT/optimus_engine_bg.wasm" 2>/dev/null || stat -f%z "$OUT/optimus_engine_bg.wasm")
echo "==> selesai: $(numfmt --to=iec --suffix=B "$SIZE_WASM" 2>/dev/null || echo "$SIZE_WASM B")"
