# Porthole

**Your Safe on Ethereum controls an account on Stellar. A Stellar contract runs the Safe's own code
on Ethereum state that it has proved. No bridge, no oracle, no zero-knowledge proof.**

- **One team, one list of owners.** Whoever leaves the Safe on Ethereum loses the account on Stellar
  too. We watched somebody else's Safe remove an owner: the same signature is
  [accepted](https://stellar.expert/explorer/testnet/tx/7778b320efb01276c82d319e159c27a1887caf16eeea518f7bb21ee069c6a5b6)
  before and
  [refused](https://stellar.expert/explorer/testnet/tx/287c9f4b0bc2f3917353a6929938991823057a034274d7fb654c7b98fbec2b81)
  after.
- **It is really Ethereum.** Our interpreter passes all 29,721 of Ethereum's own state tests that run
  code, gas included, for the rules of today and of the next upgrade.
- **One transaction, a few hundredths of an XLM at most.** Proof, the Safe's code and payment
  together.
- **Any contract, any question.** USDC, BlackRock's BUIDL, Chainlink, Uniswap: ask from your own
  Stellar contract in one call, or [in your own words from Claude Code](#ask-from-claude-code).

![The page: two owners signed, and the Safe's account pays on Stellar](docs/porthole.webp)

It builds on [sahit](https://github.com/rbeyzas/sahit), which verified Ethereum on Stellar before us,
and on an idea that [alexeuler](https://ethresear.ch/t/onchain-computation-proofs-for-evm/17804)
published in 2023. [What is new](#what-came-before-and-what-is-new) is said below.

## How to run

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
4. **An owner leaves.** Somebody else's Safe on Ethereum, before and after it removed an owner. The
   same signature is [accepted](https://stellar.expert/explorer/testnet/tx/7778b320efb01276c82d319e159c27a1887caf16eeea518f7bb21ee069c6a5b6),
   then [refused](https://stellar.expert/explorer/testnet/tx/287c9f4b0bc2f3917353a6929938991823057a034274d7fb654c7b98fbec2b81).
5. **Bring your own Safe.** It has an account on Stellar already, at an address that follows from
   the Safe's.

The page talks to Ethereum and to Stellar's test network. When a server does not answer, press
**Show the recording**: then the same contracts run on Stellar's own contract host, compiled for the
browser, with recorded state of both networks and the clock of the recording. The page always says
which of the two you see.

The same in a terminal, after `npm install`: `npm run demo`, or without a network
`npm run demo -- --recorded`.

## Ask from Claude Code

The repository brings a connector for programs that speak the
[Model Context Protocol](https://modelcontextprotocol.io). Open your clone in
[Claude Code](https://claude.com/claude-code), accept the connector `porthole`, and say what you want:

- *How large is BlackRock's BUIDL fund? Give me the proof.*
- *Now falsify that proof in every way you can.*
- *Write me a Stellar contract that asks how much USDC a holder has.*
- *Prepare a payment of 25 XLM from our Safe.*

To have it in another project, run this there:
`claude mcp add porthole -- node /path/to/porthole/packages/mcp/dist/server.js`

| Tool | What it does |
| --- | --- |
| `ask_ethereum` | Asks any contract on Ethereum. Porthole answers on Stellar, then the same contract answers again on your computer. Gives the answer, the block and a file with the proof |
| `check_proof` | Lets the contract answer again from such a file, and compares its validators with those that Ethereum's servers name. Can falsify the proof first, in seven ways, and says how each lie is refused |
| `write_stellar_contract` | Writes a Stellar contract that asks your question, and compiles it if Rust and the Stellar CLI are installed. If not, it says that nobody compiled it |
| `safe_account` | The Stellar address of a Safe, its balance, and its owners and threshold with proof |
| `prepare_safe_payment` | What the owners sign for a payment, and a link to the page where they sign and send it |

**If a check fails, there is no answer**, but the name of what failed. The connector never falls back
on what a server says. **It holds no key**: it cannot sign and cannot send. It runs with Node alone,
from [one file](packages/mcp/dist) that GitHub compiles again on
[every push](.github/workflows/checks.yml) and compares.

What the copy on your computer still takes from others: the state of the Stellar contracts, from a
Stellar server. The connector compares their code and settings with this repository, and the
validators they trust with Ethereum's servers. If none of those can be reached, it says so.

### Next to other connectors for Safe

We read the code of two before we built ours. If you want to manage a Safe on Ethereum itself, they
do things that ours does not.

| | What it does | Where its answers come from | Keys |
| --- | --- | --- | --- |
| [safe-mcp-server](https://github.com/5ajaki/safe-mcp-server) | Lists and decodes the transactions of a Safe | Safe's transaction service | none |
| [mcp-safe](https://github.com/dennisonbertram/mcp-safe) | Creates Safes, proposes and executes transactions, changes owners, on eight networks | The Ethereum server that you configure | A private key is a parameter of the tools that send |
| Porthole | Asks any contract, with proof. Gives a Safe an account on Stellar and prepares its payments there. Changes nothing on Ethereum | Ethereum's validators, checked on Stellar and on your computer | none, the owners sign in their wallets |

## In your own program

[`packages/kit`](packages/kit/README.md) is the TypeScript behind the page and the connector: ask,
keep and check proofs, call your own contract, pay from a Safe. `npm run package` packs it as
`stellar-porthole`, installs it in an empty folder and runs the examples of its README there. It is
not on npm yet.

## Who it is for

Teams that manage money with a [Safe](https://safe.global) on Ethereum and also work on Stellar.
Today they need a second set of keys there, and must remember to change it whenever somebody joins
or leaves. Forget it once, and a former colleague still holds a key to the money. With Porthole the
Safe stays the only place where owners are managed, and they sign with the Ethereum keys they have.

And everybody who writes contracts for Stellar and needs a fact from Ethereum: a balance, a price, the
size of a fund. A Stellar contract can ask any Ethereum contract any question that `eth_call` can
answer. [`examples/fund-size`](examples/fund-size/src/lib.rs) does it in one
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
| Porthole | [`CBAWKDUO…`](https://stellar.expert/explorer/testnet/contract/CBAWKDUOVNI7LNY2IVSRUNIDIK6QXLGYIO74DBDHER7YHN6BXIEUGOGM) | [`CBW3WVR7…`](https://stellar.expert/explorer/testnet/contract/CBW3WVR746S6Q7MSQIVT7XMT2XJLWLOCBLQOQIQ2NNCBMLKB7A62X3ZU) |
| Light client | [`CACQOOPJ…`](https://stellar.expert/explorer/testnet/contract/CACQOOPJSDNJ7EZPP72PVMEQGUDJA4DLSJYQLTL32JNKIG4LBSANP35Z) | [`CDP25VE5…`](https://stellar.expert/explorer/testnet/contract/CDP25VE5Q7FAIOQ6U7FBLTBYS43HC2BHJIXHFLZYCH3WCS2IBNEC4TCT) |
| Accounts of Safes | [`CBX7DQFA…`](https://stellar.expert/explorer/testnet/contract/CBX7DQFA2SL26YAKLIMFIWNWKVUA3FIUOABPP5U6HVT33TO3X6WVUFJ3) | [`CBTYGXNV…`](https://stellar.expert/explorer/testnet/contract/CBTYGXNVPBOQ3U6ECKE2ZGG77FUNNHX6WZYBCIXKSQZ6VKWQLFOFEGXW) |

The demo's Safe is
[`0x12afBBF4…`](https://sepolia.etherscan.io/address/0x12afBBF475ed8Bd12E3b922F418946C2f6780F09) on
Sepolia and [`CA5WCM5F…`](https://stellar.expert/explorer/testnet/contract/CA5WCM5F2JCPRA6QK2MUHA3UC2DZLASQYZO4DEQFGPMNWVJCT26XK4XV)
on Stellar. No contract has an owner or can be upgraded.

| Transaction | |
| --- | --- |
| The Safe pays 25 XLM | [`97994c41…`](https://stellar.expert/explorer/testnet/tx/97994c418df51bd1f38045f5fcf00d9b96301d5a59ec67f6b6a73b69759e9183) |
| Uniswap's Quoter, which swaps and takes it back, says what one ether costs | [`d500a5d3…`](https://stellar.expert/explorer/testnet/tx/d500a5d3b05042147a677221968bb07ff29909df6b3e276ff957521834904a2c) |
| The example contract asks for the size of BUIDL | [`df55c9f1…`](https://stellar.expert/explorer/testnet/tx/df55c9f11ce1d27469a5d4a9746914c1a4cf5d723c205c4ff49521f9873bd21c) |
| Attempts to cheat, each refused with a name | [`docs/ATTACKS.md`](docs/ATTACKS.md) |

`npm run verify` compares these contracts and their settings with this repository, and the validators
and blocks they trust with Ethereum. `npm run deploy` puts up a fresh set.

## What we checked

| Check | Result | Run it |
| --- | --- | --- |
| Ethereum's own [state tests](https://github.com/ethereum/execution-specs) for the rules of today (Osaka) and of the next upgrade (Amsterdam), gas included | 29,721 of the 29,721 that run code. The other 1,850 are about transactions that Ethereum rejects before any code runs | [every push](.github/workflows/checks.yml) |
| Random programs, compared with [revm](https://github.com/bluealloy/revm) | 928,000, no difference | [every push](.github/workflows/checks.yml), new ones |
| Recorded calls to real contracts: Aave, Curve, Uniswap, Chainlink, BUIDL, ten Safes of three versions | 81 of 81 as on Ethereum | [every push](.github/workflows/checks.yml) |
| The same with random damage to the proof | 1,200, never a wrong answer | [every push](.github/workflows/checks.yml) |
| Blocks of the light client, compared with several Ethereum servers | no field differs | `npm run compare` |
| Attempts to cheat on the test network | all refused | `npm run attacks` |
| Answers of the connector, compared with an Ethereum server, and seven lies about each | no difference, all refused | `npm run connector` |
| Stellar contracts that the connector writes, with every kind of type in Solidity's ABI, compiled and run in Stellar's contract host | each value comes back unchanged | [every push](.github/workflows/checks.yml) |
| The contracts compiled again on another computer | the same bytes as the deployed ones | [every push](.github/workflows/checks.yml), then `npm run verify` |

## What it costs

Asking is a simulation and free. In a transaction, all fees on the test network:

| | XLM | of 400 M instructions |
| --- | --- | --- |
| A question, or a payment by a Safe | 0.002 to 0.031 | 10 to 113 M |
| Bringing a light client up to date after a day | 0.017 to 0.027 | |
| Opening the account of a Safe | 0.005 | 2 M |

Stellar also charges rent. The contracts and the saved Ethereum codes cost about 800 XLM for 180
days, once for everybody. Payments only renew the account's own few bytes.

## Limits, and whom you trust

- **This version is for Stellar's test network.** Do not give it real money.
- **You trust whoever deployed a light client** to have started it from the real Ethereum, until you
  check it with `npm run verify`. After that nobody can change its settings or its code.
- **You trust Ethereum's sync committee**: 512 validators drawn at random every 27 hours, of whom two
  thirds must sign. They are not punished for signing a lie, as validators otherwise are.
- **It is late.** Ethereum needs 13 to 20 minutes to make a block final. The account refuses a state
  older than 30 minutes, so an owner who was removed can still sign for that long.
- **If Ethereum stops making blocks final, the Safe's account is frozen** until it goes on. If that
  takes more than a day, the light client can only follow the change of validators while two thirds of
  the committee still sign. In a bad outage they may not, and then it stops for good. So it does after
  14 days without a final block, when its committee is too old to trust. We tested this on a chain made
  up for the purpose, not in a real outage.
- **The way out must be chosen before.** While all is well, the Safe can move its account to another
  Porthole. It can also name an address that may do so once the account has approved nothing for a
  time that the Safe chooses, 30 days or more. That address then controls the account, even if the
  Safe could still answer. Without such an address, a frozen account stays frozen.
- **Read only.** Nothing on Ethereum changes, and a call with `value` or as a contract creation is
  not possible.
- **What it cannot do it refuses**, by name. It never guesses. The limits are those of a Stellar
  transaction: 400 M instructions, 40 MB of memory, 129 KB of data.
- **The types of an answer come from whoever asks.** A contract returns only bytes. Bytes that a type
  does not allow are refused, but a number that is read as another kind of number is not noticed.
- **As in `eth_call`, a question pays nothing**: `GASPRICE` and `BASEFEE` are zero.
- **Signatures with a high `s`** are brought to the low form before Stellar's function sees them,
  because Ethereum's `ecrecover` accepts both.
- **What wallets show.** The page shows the sentence, and the account refuses signatures for any other.
  But a wallet that signs for a Safe, as on the page, displays a `SafeMessage` with a hash, not the
  sentence. An owner has to trust the page there, or compute the hash again. We tried MetaMask, and
  have not tried the Safe's own app, which receives the message itself.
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
