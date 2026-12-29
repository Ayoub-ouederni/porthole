# Porthole

**Your Safe on Ethereum controls an account on Stellar. A Stellar contract runs the Safe's own code
on Ethereum state that it has proved. No bridge, no oracle, no zero-knowledge proof.**

It builds on [sahit](https://github.com/rbeyzas/sahit), which verified Ethereum on Stellar first, and
on an idea that [alexeuler](https://ethresear.ch/t/onchain-computation-proofs-for-evm/17804)
published in 2023. [What is new](#what-came-before-and-what-is-new) is said below.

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
  how a contract can run Ethereum code on proven state, to show on Ethereum itself what a call
  returned in an earlier block.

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

The update of the light client and the call are one transaction, so there is no server of ours in
between: whoever asks brings the news from Ethereum along. Somebody has to do so at least every 14
days, or the light client stops for good. For the contracts below, a
[daily job on GitHub](.github/workflows/keep.yml) does it, and anybody else can.

What the owners sign contains the network, the account, a number that works once,
and a sentence such as "Send 25 XLM to G…" that the account writes itself.

[`docs/FORMAT.md`](docs/FORMAT.md) describes all formats.

## On Stellar's test network

| | Ethereum | Sepolia |
| --- | --- | --- |
| Porthole | [`CDOVRNFR…`](https://stellar.expert/explorer/testnet/contract/CDOVRNFRXHPY4BBVMRNBV4MG7K3R5B4BPVDJXX7VIATRDCQLTKVW6FMJ) | [`CAT5WZSQ…`](https://stellar.expert/explorer/testnet/contract/CAT5WZSQNVZPDOOM4UECJGSLCAPLFJIIAZ6LCQITWPW5NYPRBYKYQSOP) |
| Light client | [`CA2BGLBP…`](https://stellar.expert/explorer/testnet/contract/CA2BGLBPXNTIQT3K7ITRKGZXZ4OMBRD4XLOUL6AM23LMH2HQGLYYYLBZ) | [`CBBI5FRP…`](https://stellar.expert/explorer/testnet/contract/CBBI5FRP2AMGDEZYUC7S7N4CXJ6PDIQASUGTCM57XSRMH5ZBTMOOE2RA) |
| Accounts of Safes | [`CDGQCHWH…`](https://stellar.expert/explorer/testnet/contract/CDGQCHWH4Z72H2TGNDH33SKDWN7IE4TE4L3JETZNZ2LGCERXN5QBIGYS) | [`CBPTGMKW…`](https://stellar.expert/explorer/testnet/contract/CBPTGMKW7IX4HZF3QPLOXNCFUGG44ZG3G7MJA63CT2DUCJP6RBDE6V6V) |

The demo's Safe is
[`0x12afBBF4…`](https://sepolia.etherscan.io/address/0x12afBBF475ed8Bd12E3b922F418946C2f6780F09) on
Sepolia and [`CCV76XXQ…`](https://stellar.expert/explorer/testnet/contract/CCV76XXQQW4TGBDIJOSTYMDBTO36252B7ZAXSVC5LZTU3XZTYYTV5UYM)
on Stellar. No contract has an owner or can be upgraded.

| Transaction | |
| --- | --- |
| The Safe pays 25 XLM | [`774601f1…`](https://stellar.expert/explorer/testnet/tx/774601f13040372cdf4bfa7a410e8b3d42a4862340fbd6b52e296823b1407b13) |
| Uniswap's Quoter, which swaps and takes it back, says what one ether costs | [`b415326d…`](https://stellar.expert/explorer/testnet/tx/b415326d6f45fa8ca9a18c74348faa6ffcd9197a2282e1776e0835627a0054a9) |
| The example contract asks for the size of BUIDL | [`6f7e3649…`](https://stellar.expert/explorer/testnet/tx/6f7e3649755a987f961f9105c5a12db9c917f3da163de75ff80554060556524b) |
| Attempts to cheat, each refused with a name | [`docs/ATTACKS.md`](docs/ATTACKS.md) |

`npm run verify` compares these contracts with the ones in this repository, and the settings,
validators and blocks they trust with Ethereum. `npm run deploy` puts up a fresh set.

## What we checked

| Check | Result | Run it |
| --- | --- | --- |
| Ethereum's own [state tests](https://github.com/ethereum/execution-specs) for the rules of today (Osaka) and of the next upgrade (Amsterdam), gas included | 29,721 of the 29,721 that run code. The other 1,850 are about transactions that Ethereum rejects before any code runs | [every push](.github/workflows/checks.yml) |
| Random programs, compared with [revm](https://github.com/bluealloy/revm) | 928,000, no difference | [every push](.github/workflows/checks.yml), new ones |
| Recorded calls to real contracts: Aave, Curve, Uniswap, Chainlink, BUIDL, ten Safes of three versions | 81 of 81 as on Ethereum | [every push](.github/workflows/checks.yml) |
| The same with random damage to the proof | 1,200, never a wrong answer | [every push](.github/workflows/checks.yml) |
| Blocks of the light client, compared with several Ethereum servers | no field differs | `npm run compare` |
| Attempts to cheat on the test network | all refused | `npm run attacks` |
| The contracts compiled again on another computer | the same bytes as the deployed ones | [every push](.github/workflows/checks.yml), then `npm run verify` |

## What it costs

Asking is a simulation and free. In a transaction, all fees on the test network:

| | XLM | of 400 M instructions |
| --- | --- | --- |
| A question, or a payment by a Safe | 0.002 to 0.022 | 10 to 80 M |
| Bringing a light client up to date after a day | 0.017 to 0.027 | |
| Opening the account of a Safe | 0.005 | 2 M |

Stellar also charges rent. The contracts and the saved Ethereum codes cost about 800 XLM for 180
days, once for everybody. Payments only renew the account's own few bytes.

## Limits, and whom you trust

- **Nobody has audited this.** It is on the test network. Do not give it money.
- **You trust whoever deployed a light client** to have started it from the real Ethereum, until you
  check it with `npm run verify`. After that nobody can change its settings or its code.
- **You trust Ethereum's sync committee**: 512 validators drawn at random every 27 hours, of whom two
  thirds must sign. They are not punished for signing a lie, as validators otherwise are.
- **It is late.** Ethereum needs 13 to 20 minutes to make a block final. The account refuses a state
  older than 30 minutes, so an owner who was removed can still sign for that long.
- **If Ethereum stops making blocks final, the Safe's account is frozen** until it goes on. The light
  client follows the change of validators through such a time, but after 14 days without a final
  block it stops for good, because its committee is too old to trust.
- **The way out must be chosen before.** While all is well, the Safe can move its account to another
  Porthole. It can also name an address that may do so once the account has approved nothing for a
  time that the Safe chooses, 30 days or more. That address then controls the account, even if the
  Safe could still answer. Without such an address, a frozen account stays frozen.
- **Read only.** Nothing on Ethereum changes, and a call with `value` or as a contract creation is
  not possible.
- **What it cannot do it refuses**, by name. It never guesses. The limits are those of a Stellar
  transaction: 400 M instructions, 40 MB of memory, 129 KB of data.
- **As in `eth_call`, a question pays nothing**: `GASPRICE` and `BASEFEE` are zero.
- **Signatures with a high `s`** are brought to the low form before Stellar's function sees them,
  because Ethereum's `ecrecover` accepts both.
- **What wallets show.** The page shows the sentence, and the account refuses signatures for any other.
  But a wallet that signs for a Safe, as on the page, displays a `SafeMessage` with a hash, not the
  sentence. An owner has to trust the page there, or compute the hash again. We have not tried the
  Safe's own app, which receives the message itself.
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
  [`instructions.rs`](crates/evm/src/instructions.rs).
- **An invalid signature or curve point stops the whole transaction.** If that must be an ordinary
  result, put the check into a contract of its own and use `try_`. See
  [`contracts/precompiles`](contracts/precompiles/src/lib.rs).

## License

Apache-2.0, see [LICENSE](LICENSE). [AGENTS.md](AGENTS.md) explains the repository to whoever works
on it. The pictures were made with AI, see [`web/src/art`](web/src/art/README.md).
