# Porthole

**Your Safe on Ethereum controls an account on Stellar. A Stellar contract runs the Safe's own code
on Ethereum state that it has proved. No bridge, no oracle, no zero-knowledge proof.**

![The page: two owners signed, and the Safe's account pays on Stellar](docs/porthole.webp)

## Try it

You need [Node.js](https://nodejs.org) 22.18 or newer. Nothing else: no wallet, no key, no Rust, no
`npm install`.

```sh
git clone https://github.com/Ayoub-ouederni/porthole.git && cd porthole && npm start
```

Open http://localhost:4104.

1. **Ask.** How much USDC does an address have, how large is BlackRock's BUIDL fund, what does
   Chainlink say ether costs, or any other question to any contract. The answer of the contract on
   Stellar stands next to the answer of an Ethereum server.
2. **Lie.** Change a stored value, the code, the block or the signature on its way to the contract.
   It refuses and names what is wrong.
3. **Pay with a Safe.** With one signature of two, the Safe's own code refuses. With two, a real
   payment goes out on Stellar's test network. Send the same approval again and it is refused.
4. **An owner leaves.** Somebody else's Safe on Ethereum, before and after it removed an owner.
5. **Bring your own Safe.** It has an account on Stellar already, at an address that follows from
   the Safe's.

The page talks to Ethereum and to Stellar's test network. When a server does not answer, press
**Show the recording**: then the same contracts run on Stellar's own contract host, compiled for the
browser, with recorded state of both networks and the clock of the recording. The page always says
which of the two you see.

The same in a terminal, after `npm install`: `npm run demo`, or without a network
`npm run demo -- --recorded`.

## Who it is for

Teams that manage money with a [Safe](https://safe.global) on Ethereum and also work on Stellar.
Today they need a second set of keys there, and must remember to change it whenever somebody joins
or leaves. With Porthole the Safe stays the only place where owners are managed.

We have not found a team that asked for this. We built it because the need seems plain, not because
a customer told us.

Everything below the Safe is general: a Stellar contract can ask any Ethereum contract any question
that `eth_call` can answer. [`examples/fund-size`](examples/fund-size/src/lib.rs) does it in one
call.

## What came before, and what is new

- [**sahit**](https://github.com/rbeyzas/sahit), from the same hackathon, verified Ethereum's sync
  committee and storage proofs on Stellar before us. Our light client is our own code, written from
  Ethereum's specification, but sahit showed that the idea fits into a Stellar transaction.
- [**alexeuler**](https://ethresear.ch/t/onchain-computation-proofs-for-evm/17804) described in 2023
  how a contract on one chain can run code of another on proven state.

New here, as far as we know:

- an interpreter for Ethereum code as a Stellar contract, with exact gas,
- proofs that something is *not* there, without which most calls cannot be answered,
- a Stellar account that obeys a Safe.

## How it works

1. **Light client** ([`contracts/ethereum`](contracts/ethereum/src/lib.rs)). Checks the signature of
   Ethereum's sync committee, 512 validators, with Stellar's BLS12-381 functions, and keeps the
   blocks that are final.
2. **Porthole** ([`contracts/porthole`](contracts/porthole/src/lib.rs)). Takes a call and a heap of
   trie nodes and codes. It hashes every item itself and looks up what the code reads by hash, down
   from the state root of the block. So a proof cannot claim anything: the data is either what
   Ethereum committed to, or it is not found and the call is refused. Then the interpreter
   ([`crates/evm`](crates/evm/src/lib.rs)) runs the code.
3. **Safe account** ([`contracts/safe-account`](contracts/safe-account/src/lib.rs)). An ordinary
   Stellar account for every application. Its "signature" is the approval of the Safe's owners: the
   account asks the Safe `isValidSignature`, through Porthole.

The update of the light client and the call are one transaction, so nobody has to keep a server
running for this. What the owners sign contains the network, the account, a number that works once,
and a sentence such as "Send 25 XLM to G…" that the account writes itself.

[`docs/FORMAT.md`](docs/FORMAT.md) describes all formats.

## On Stellar's test network

| | Ethereum | Sepolia |
| --- | --- | --- |
| Porthole | [`CAA76MAT…`](https://stellar.expert/explorer/testnet/contract/CAA76MATBAJH2ZPZ77VPVXOMBRWL24TQBLPDUJQLOHPJYPIHEYSJZOIR) | [`CDH3KSZE…`](https://stellar.expert/explorer/testnet/contract/CDH3KSZEJUQWFP5ESBKDSQD55DHBTKK5FLBHLIXSDSAHHN7MVT4NGMD7) |
| Light client | [`CCDSDMYQ…`](https://stellar.expert/explorer/testnet/contract/CCDSDMYQDSJA42EST4ZIIGS2QP42DIZAPW7HIGACDSGPRMS3GY4PKASH) | [`CDG2MKLI…`](https://stellar.expert/explorer/testnet/contract/CDG2MKLI4WTABIE3W3BPOZ52SNLFIPFESG3LTRHEB5O6V7WLZR6CFKYT) |
| Accounts of Safes | [`CCX5E2LS…`](https://stellar.expert/explorer/testnet/contract/CCX5E2LSBJRSIOG4GPBSWD3GX5KFI4PSZQCKPIIFXPEBRDQP7WDE5OIF) | [`CAG365K2…`](https://stellar.expert/explorer/testnet/contract/CAG365K2FIINHDCLHENVZFE652D2LBCJT7MM4CEPW5FN2ZLTG34JPNP5) |

The demo's Safe is
[`0x12afBBF4…`](https://sepolia.etherscan.io/address/0x12afBBF475ed8Bd12E3b922F418946C2f6780F09) on
Sepolia and [`CAC23D2Z…`](https://stellar.expert/explorer/testnet/contract/CAC23D2Z5ZKSY42DWGNNPFRJLAN6KIDPPLXLNNBH5SXNBW6OSK45LMF6)
on Stellar. No contract has an owner or can be upgraded.

| Transaction | |
| --- | --- |
| The Safe pays 25 XLM | [`9eabf449…`](https://stellar.expert/explorer/testnet/tx/9eabf449cbca3ff015a0613c8c3663757f8f734186133ff3c76ce3c594e8e33c) |
| Uniswap's Quoter, which swaps and takes it back, says what one ether costs | [`e3160cbd…`](https://stellar.expert/explorer/testnet/tx/e3160cbd004d475b75e823722005e59a987a26f24e63ed18a0947b83670a71e0) |
| The example contract asks for the size of BUIDL | [`d10ffbd8…`](https://stellar.expert/explorer/testnet/tx/d10ffbd82dc1ed50c95f8d569dfc1202daf70b29da4896bcb028da6e3499c3a9) |
| Attempts to cheat, each refused with a name | [`docs/ATTACKS.md`](docs/ATTACKS.md) |

`npm run verify` compares these contracts with the ones in this repository, and the blocks they know
with Ethereum. `npm run deploy` puts up a fresh set.

## What we checked

| Check | Result | Run it |
| --- | --- | --- |
| Ethereum's own tests for the rules of today (Osaka) and of the next upgrade (Amsterdam), gas included | 29,721 of 29,721 | [every push](.github/workflows/checks.yml) |
| Random programs, compared with [revm](https://github.com/bluealloy/revm) | 928,000, no difference | [every push](.github/workflows/checks.yml), new ones |
| Recorded calls to real contracts: Aave, Curve, Uniswap, Chainlink, BUIDL, ten Safes of three versions | 81 of 81 as on Ethereum | [every push](.github/workflows/checks.yml) |
| The same with random damage to the proof | 1,200, never a wrong answer | [every push](.github/workflows/checks.yml) |
| Blocks of the light client, compared with several Ethereum servers | no field differs | `npm run compare` |
| Attempts to cheat on the test network | all refused | `npm run attacks` |

## What it costs

Asking is a simulation and free. In a transaction, all fees on the test network:

| | XLM | of 400 M instructions |
| --- | --- | --- |
| A question, or a payment by a Safe | 0.004 to 0.021 | 10 to 70 M |
| Bringing a light client up to date after a day | 0.017 to 0.024 | |
| Opening the account of a Safe | 0.005 | 2 M |

Stellar also charges rent. The contracts and the saved Ethereum codes cost 700 to 800 XLM for 180
days, once for everybody. Payments only renew the account's own few bytes.

## Limits, and whom you trust

- **Nobody has audited this.** It is on the test network. Do not give it money.
- **You trust Ethereum's sync committee**: 512 validators drawn at random every 27 hours, of whom two
  thirds must sign. They are not punished for signing a lie, as validators otherwise are.
- **It is late.** Ethereum needs 13 to 20 minutes to make a block final. The account refuses a state
  older than 30 minutes, so an owner who was removed can still sign for that long.
- **If Ethereum stops making blocks final, the Safe's account is frozen** until it goes on. After 14
  days without an update a light client stops for good, because its committee is too old to trust.
  While all is well, the Safe can move its account to another Porthole, and it can name an address
  that may do so after a long silence. Without such an address, a frozen account stays frozen.
- **Read only.** Nothing on Ethereum changes, and a call with `value` or as a contract creation is
  not possible.
- **What it cannot do it refuses**, by name. It never guesses. The limits are those of a Stellar
  transaction: 400 M instructions, 40 MB of memory, 129 KB of data.
- **Signatures with a high `s`** are brought to the low form before Stellar's function sees them,
  because Ethereum's `ecrecover` accepts both.
- **What wallets show.** The Safe app shows the owners the sentence. A wallet that is asked to sign
  directly, like on the page, shows a `SafeMessage` with the hash of it.
- **The Safe reads only as many signatures as it needs.** Two good ones and a bad third are fine.

What is not real in the demo: the test network's coins, the three payees, and the demo's Safe, whose
keys [Hardhat](https://hardhat.org) publishes. Anybody can change that Safe. If somebody does, the
live payment fails and the recording still works. Stellar resets its test network now and then;
after that, `npm run deploy` puts everything up again.

## If you write contracts for Stellar

Two things that we learned the hard way:

- **A `match` in a loop is charged for all of its arms.** Stellar's Wasm engine charges for a whole
  `block` when the program enters it, including the parts that it then jumps over. An interpreter is
  one large `match` in a loop, and ours first cost 49,000 instructions for each Ethereum
  instruction. With a small function for each and a table of functions it costs 14 times less. See
  [`table.rs`](crates/evm/src/table.rs).
- **An invalid signature or curve point stops the whole transaction.** If that must be an ordinary
  result, put the check into a contract of its own and use `try_`. See
  [`contracts/precompiles`](contracts/precompiles/src/lib.rs).

## License

Apache-2.0, see [LICENSE](LICENSE). [AGENTS.md](AGENTS.md) explains the repository to whoever works
on it. The pictures were made with AI, see [`web/src/art`](web/src/art/README.md).
