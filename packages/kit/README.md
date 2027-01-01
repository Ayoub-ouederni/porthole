# stellar-porthole

**Ask any contract on Ethereum from Stellar, and get a proof with the answer.** A Stellar contract
runs the Ethereum contract's own code on state that Ethereum's validators signed. This package finds
the proof, asks, and checks the answer again on your computer.

It also opens the Stellar account that every [Safe](https://safe.global) on Ethereum has: the Safe's
owners sign with their Ethereum keys, and the account pays on Stellar.

[Porthole](https://github.com/Ayoub-ouederni/porthole) explains how it works. It runs on Stellar's
test network with demonstration money.

```sh
# in a clone of the repository
npm install && cd packages/kit && npm pack
# then, in your project
npm install /path/to/porthole/packages/kit/stellar-porthole-0.1.0.tgz
```

Node.js 22.18 or newer, or a browser with a bundler. No key and no account are needed to ask.

## Ask

```ts
import { ask, formatAmount } from "stellar-porthole";

// How large is BlackRock's BUIDL fund on Ethereum?
const { values, answer, signers } = await ask({
  network: "mainnet",
  contract: "0x7712c34205737192402172409a8F7ccef8aA2AEc",
  function: "totalSupply()(uint256)",
  args: [],
});
console.log(`${formatAmount(values[0] as bigint, 6)} dollars at block ${answer.block}, signed by ${signers} of 512`);
```

The notation is that of the command line tool `cast`: the name, the types of the arguments, the types
of the answer. Arguments are texts, such as `"1500000"`, `"0x…"` or `"[1, 2]"`.

If a check fails, `ask` throws a `Refusal`. Its `name` says why, for example `StorageNotProven` or
`BadSignature`, and its `message` explains it.

## Keep the proof

```ts
import { ask, check, compareValidators, readProof, writeProof } from "stellar-porthole";

const text = writeProof(
  await ask({
    network: "mainnet",
    contract: "0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419",
    function: "latestRoundData()(uint80,int256,uint256,uint256,uint80)",
    args: [],
  }),
);

// Later, or on another computer. This needs no network.
const proof = readProof(text);
const { values } = await check(proof);
console.log(`One ether cost ${Number(values[1]) / 1e8} dollars`);

// This does: are the validators in the proof those that Ethereum's servers name? Always look before
// you rely on a proof from somebody else, who could have invented validators and signed for them.
console.log(await compareValidators(proof));
```

## Call your own contract

A Stellar contract that asks Porthole takes `updates`, `block` and `proof` from its caller, like
[this example](https://github.com/Ayoub-ouederni/porthole/blob/main/examples/fund-size/src/lib.rs).
Here is the caller. Simulating is free. To send it, give `LiveStellar` a `payer` and use `send`.

```ts
import { codec, deployments, fromHex, LiveStellar, openPorthole, proofArguments, questionCall } from "stellar-porthole";

const token = "0x7712c34205737192402172409a8F7ccef8aA2AEc";
const stellar = new LiveStellar(deployments);

// The same question as in the contract, to find out what must be proven.
const { call } = questionCall({ network: "mainnet", contract: token, function: "totalSupply()(uint256)", args: [] });
const { evidence } = await openPorthole("mainnet", stellar).ask(call);

const { value, failure } = await stellar.simulate({
  contract: "CDHDIGGIRZ7IK33D3FYTZBT4H46RTHPJDGQ3SL2O2LV7C4RTRNOH5YPP",
  method: "size",
  args: [codec.bytesN(20).encode(fromHex(token)), ...proofArguments(evidence)],
});
console.log(failure?.name ?? value?.type);
```

## Pay from a Safe

```ts
import { deployments, fromHex, LiveStellar, openSafeAccounts, parseAmount, transfer } from "stellar-porthole";
import { Asset } from "@stellar/stellar-sdk";

const safe = fromHex("0x12afBBF475ed8Bd12E3b922F418946C2f6780F09");
const accounts = openSafeAccounts("sepolia", new LiveStellar(deployments));
const account = await accounts.address(safe);

const xlm = Asset.native().contractId(deployments.passphrase);
const payee = "GDEG67XZHBY4CCU2AD43CFPTH6V2EFJIKAK33XIAXMA2JY2HQJWIZIT2";
const proposal = await accounts.propose(safe, account, transfer(xlm, account, payee, parseAmount("25", 7)));

console.log(proposal.request.actions); // What the owners approve, in the words of the account
console.log(proposal.safeMessageData); // What each of them signs, for eth_signTypedData_v4
```

`readSignature(proposal.safeMessage, bytes)` reads what a wallet returns, `accounts.approve` tries the
payment with the signatures, and `accounts.send` sends it.

## License

Apache-2.0
