#!/bin/sh
# Compiles Stellar's contract host for browsers and Node into wasm/stellar_host.wasm. The demo
# needs it only to replay recordings without a network. Needs Rust 1.101.0.
#
#     npm run build:engine
set -eu
cd "$(dirname "$0")/.."
cargo build --package engine --profile engine --target wasm32-unknown-unknown
cp target/wasm32-unknown-unknown/engine/engine.wasm wasm/stellar_host.wasm
