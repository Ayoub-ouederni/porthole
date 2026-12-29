# Formats

These formats are frozen. The Rust definitions in [`crates/types`](../crates/types/src) are the
reference, [`packages/kit`](../packages/kit/src) builds them in TypeScript, and both are tested
against the same bytes in [`vectors/format.json`](../vectors/format.json).

## From a question to an answer

1. **Block.** `Update` carries a beacon block header, the sync committee's signature over it, a
   branch showing which header that block's state calls finalized, and a branch from there to an
   execution block header. The light client checks all of it and keeps a `Block`.
2. **State.** `Block.state_root` is the root of Ethereum's state trie. `Proof.nodes` holds the trie
   nodes on the way to every account and storage slot the call reads.
3. **Code.** An account names its code by hash. The code comes in `Proof.codes`, or was saved
   before and is named in `Proof.stored_codes`.
4. **Answer.** The contract runs `Call` and returns an `Answer`.

## `Proof`

| Field | Content |
| --- | --- |
| `nodes` | RLP of trie nodes, as returned by `eth_getProof` in `accountProof` and `storageProof[].proof`. Every node once, in any order. |
| `codes` | Contract code, as returned by `eth_getCode`. In any order. |
| `stored_codes` | Keccak-256 of codes saved with `store_code`. |

There are no paths, keys, values or indices in a proof. The contract hashes every item itself and
looks up what it needs by hash, starting from `state_root`. So a proof cannot claim anything: it
either contains the data Ethereum committed to, or the lookup fails and the call is refused.

- **A slot that was never written reads as zero** only if the nodes prove that it is absent.
- **Account addresses and slots are hashed with Keccak-256** to get the path, as in Ethereum.
- **Block hashes** (`BLOCKHASH`) need no extra data: since EIP-2935, Ethereum keeps them in the
  storage of a system contract, so they are proven like any other slot.
- **Superfluous items** cost a little and change nothing.

If something is missing, the call fails with `AccountNotProven`, `StorageNotProven` or
`CodeNotProven`, and a `Missing` event in the simulation names the account and slot.

## `Update`

All hashes in a branch are 32 bytes, concatenated, deepest first. Their number follows from the
generalized index in `Config.forks`; a branch of another length is refused.

Public keys and signatures are uncompressed (`x || y`, big endian, `c1` before `c0` in the
signature), which is what Stellar's BLS12-381 functions take. The contract compresses `x` and the
sign of `y` again to check a key against Ethereum's hash of it.

**Forks have no dates.** Validators sign the fork version along with every header, so a valid
signature shows which fork was active. `signature_fork`, `attested_fork` and `execution.fork` name
the layout of each part. How the client keeps an update from naming the wrong one is described in
`contracts/ethereum/src/forks.rs`.

## Answers

`Answer.outcome` tells a returned value from a `revert` and from a call that Ethereum stopped, for
example for lack of gas. All three are answers: they are what Ethereum would have said. Whenever
Porthole cannot be sure of that, it fails with a named error instead.
