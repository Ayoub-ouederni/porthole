#!/bin/sh
# Compiles the contracts into wasm/. Needs Rust 1.101.0 and the Stellar CLI 30.1.0; with these the
# files come out byte for byte as they are deployed.
#
#     npm run build:contracts
set -eu
cd "$(dirname "$0")/.."
for name in ethereum precompiles safe-account safe-registry; do
  stellar contract build --package "porthole-$name" --out-dir wasm
done
stellar contract build --package porthole --out-dir wasm
stellar contract build --package fund-size --out-dir wasm/examples
