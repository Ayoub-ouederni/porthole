# Working on Porthole

A Stellar contract that runs Ethereum code on proven Ethereum state, and Stellar accounts that obey
a Safe on Ethereum. [README.md](README.md) says what and why, [docs/FORMAT.md](docs/FORMAT.md) has
the formats.

## Run it

```sh
npm start                      # the page at http://localhost:4104, compiled already, no install
npm install
npm run demo                   # the same in a terminal, on the live networks
npm run demo -- --recorded     # without a network
npm run verify                 # are the contracts on Stellar those of this repository?
npm run connector              # the MCP connector of .mcp.json, compared with an Ethereum server
```

Node.js 22.18 or newer runs the TypeScript files as they are.

## Test it

```sh
npm run check && npm test                                              # kit, page and connector, no network
npm run test:contracts                                                 # contracts that the connector writes
npm run package                                                        # the npm package in an empty folder
cargo test --workspace --exclude engine --profile checked              # contracts and crates
cargo clippy --workspace --exclude engine --all-targets -- -D warnings
cargo build --profile checked -p conformance
target/checked/random 60                                               # against revm, 60 seconds
target/checked/recorded wasm vectors/calls.json 1200                   # real calls, damaged proofs
target/checked/official <state_tests directory>                        # Ethereum's tests, see checks.yml
npm run compare                                                        # light client against servers
npm run attacks                                                        # real attempts to cheat
```

Rust 1.101.0. `npm run build:contracts` needs the Stellar CLI 30.1.0 and gives the bytes in `wasm/`.
`npm run build:engine` compiles Stellar's contract host for the browser.

## Where things are

| Directory | What is in it |
| --- | --- |
| `contracts/ethereum` | Light client: sync committees, final blocks, forks |
| `contracts/porthole` | The contract that answers calls |
| `contracts/precompiles` | Ethereum's built-in functions, apart because Stellar's versions stop the transaction on bad input |
| `contracts/safe-account`, `contracts/safe-registry` | The Stellar account of a Safe, and its opening at a known address |
| `crates/evm` | The interpreter. Knows nothing about Stellar |
| `crates/proofs` | Merkle Patricia trie, presence and absence. Knows nothing about Stellar |
| `crates/types` | Types and clients of the contracts. The reference for all formats |
| `examples/fund-size` | A contract that uses Porthole. Its code is shown on the page. `npm run example` sends a call |
| `packages/kit` | TypeScript: updates, proofs, encoding, Safe messages, the demo. Also the package `stellar-porthole`, see `npm run package` |
| `packages/mcp` | The connector for Claude Code. `PORTHOLE_RECORDED=1` answers from the recording and asks a network only who the validators are, `PORTHOLE_PAGE` says where the page is |
| `scripts` | The commands in `package.json` |
| `web` | The page, Preact and Vite. `npm run dev`, then `npm run build` writes `web/dist` |
| `tools/conformance` | Tests against Ethereum and revm |
| `tools/engine` | Stellar's contract host as a Wasm module, for the recording |
| `recordings` | State of both networks for the demo without a network |
| `vectors` | Bytes that Rust and TypeScript must agree on, recorded calls and beacon data |
| `wasm` | The compiled contracts that are deployed, and the contract host |

## Rules

- What is not supported is refused by name. Never return an answer that might be wrong.
- No large `match` in a loop in contract code: Stellar charges for every arm. See
  `crates/evm/src/instructions.rs`.
- `web/dist` and `packages/mcp/dist` are committed, so that `npm start` and the connector need nothing.
  Run `npm run build` after a change in `web`, `packages` or `recordings`; the checks on GitHub compare.
- The connector writes nothing but the protocol to its standard output. It has no key and gets none.
- After a change in a contract: `npm run build:contracts`, `npm run deploy`, `npm run record:demo`,
  `npm run build`. A deployed contract cannot be upgraded.
