#!/usr/bin/env bash
# Builds the OPTIMUS Rust engine for the Vercel serverless functions.
#
# Vercel runs Node, not Rust, so the analysis that protects the data has to
# travel as WebAssembly. This produces `lib/engine/engine.js`: wasm-bindgen's
# Node glue with the module embedded as base64, so the deployed function is
# complete without any file tracing.
#
# The browser keeps using `assets/wasm/` (built by tools/build-engine.sh). Both
# come from the same crate, so the preview a user sees and the analysis stored
# server-side are the same code.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT="$ROOT/lib/engine"

export PATH="/usr/bin:$HOME/.cargo/bin:$PATH"

if ! command -v wasm-bindgen >/dev/null 2>&1; then
  echo "wasm-bindgen CLI tidak ditemukan." >&2
  echo "Install dengan: cargo install wasm-bindgen-cli --version 0.2.130 --locked" >&2
  exit 1
fi

CRATE_VERSION="$(grep -A2 '^\[target' "$ROOT/engine/Cargo.toml" | grep -o '=0\.2\.[0-9]*' | head -1 | tr -d '=')"
CLI_VERSION="$(wasm-bindgen --version | awk '{print $2}')"
if [ "${CRATE_VERSION:-}" != "$CLI_VERSION" ]; then
  echo "Ketidakcocokan versi: crate=$CRATE_VERSION cli=$CLI_VERSION" >&2
  exit 1
fi

echo "==> cargo build --target wasm32-unknown-unknown --release"
(cd "$ROOT" && cargo build -p optimus-engine --target wasm32-unknown-unknown --release --locked 2>/dev/null \
  || cargo build -p optimus-engine --target wasm32-unknown-unknown --release)
WASM="$ROOT/target/wasm32-unknown-unknown/release/optimus_engine.wasm"
[ -f "$WASM" ] || { echo "WASM tidak dihasilkan: $WASM" >&2; exit 1; }

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

echo "==> wasm-bindgen --target nodejs"
wasm-bindgen "$WASM" --target nodejs --no-typescript --out-dir "$TMP" --out-name engine

echo "==> sematkan wasm sebagai base64"
node "$ROOT/tools/embed-wasm.mjs" "$TMP/engine.js" "$TMP/engine_bg.wasm" "$OUT/engine.js"

node -e "
  const engine = require('$OUT/engine.js');
  const hasil = engine.inventory_preview({ name: 'Susu UHT', description: '2 liter, kedaluwarsa 12 Desember 2026', today: '2026-12-05' });
  if (!hasil || !hasil.metadata) { console.error('Mesin tidak mengembalikan metadata.'); process.exit(1); }
  console.log('==> uji cepat:', hasil.metadata.category, '|', hasil.metadata.expiration_date || 'tanpa tanggal');
"
