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

**Without finality.** The next committee normally comes with a block that is final in the same period
of 27 hours. If the newest header that the light client relies on is more than a period old, it also
takes the committee from a header that two thirds of the known committee signed but that is not final,
as Ethereum's light client protocol does. It never reports the block of such a header as final.

## Calls

| Call | What it does |
| --- | --- |
| `porthole.update_and_call(updates, block, call, proof, max_age)` | Brings the light client up to date and answers, in one transaction. |
| `porthole.call(block, call, proof, max_age)` | Answers about a block that the light client already has. |

`block` is the number of the block that the proof is about, or 0 for the newest one that the light
client knows. Naming it matters when others use the same light client: if somebody else's update
arrives first, a proof for the block before is still good, as long as `max_age` allows it.

`max_age` is in seconds. Ethereum needs 13 to 20 minutes to make a block final, so anything below
that is refused with `StateTooOld`.

## `Approval`

What a Safe's Stellar account takes in place of a signature.

| Field | Content |
| --- | --- |
| `updates`, `block`, `proof` | As above, for the question `isValidSignature` to the Safe. |
| `signatures` | The owners' signatures in the order of their addresses, as the Safe itself wants them. |
| `assets` | Code and issuer of tokens that the owners should see by name. The contract checks them. |

The owners sign a `SafeMessage` around this EIP-712 message, which the account writes itself:
`StellarApproval(string network,string account,string[] actions,bytes32 payload)`. `payload` is the
hash that Stellar wants signed. It covers the network, the call with all arguments, a number that
Stellar accepts only once, and the ledger after which it is worthless.

## Answers

`Answer.outcome` tells a returned value from a `revert` and from a call that Ethereum stopped, for
example for lack of gas. All three are answers: they are what Ethereum would have said. Whenever
Porthole cannot be sure of that, it fails with a named error instead.

## A proof as a file

What the connector and `writeProof` keep is JSON with `format`, now `porthole-proof-1`, and

| Field | Content |
| --- | --- |
| `question` | Network, contract, function and arguments as people write them. |
| `answer` | The `Answer`. |
| `evidence` | `updates`, `block` and `proof` as above, with every code in full. |
| `stellar` | The entries of Stellar's ledger that the contracts read, and the ledger's time. |

Whoever checks the file runs the contracts on these entries. They count only if the codes have the
hashes in [`deployments.json`](../deployments.json) and the contracts the settings of this repository.
What the contracts had found out before does not count: a block that the light client kept or a code
that Porthole saved is left out, and the light client starts from an older block than the one in the
file. So it verifies the signature again.

Who the validators are is the one thing that a file cannot show. Somebody could invent 512 and sign
for them, so **a file proves something only together with that comparison**: `compareValidators` asks
Ethereum's servers, and `check_proof` says `holds: false` if it can reach none.

## A payment as a link

`#safe=<network>:<address>&pay=<entry>&signed=<signatures>` after the address of the page. `entry` is
Stellar's `SorobanAuthorizationEntry` in base64, without a signature, and `signed` holds those that
were collected, 65 bytes each. Browsers do not send what stands after `#`. The page believes none of
it: it asks the account again what the owners sign, and refuses an approval that would be good for
longer than an hour.
