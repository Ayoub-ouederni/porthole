/**
 * Puts the example contract on Stellar's test network and lets it ask for the size of BlackRock's
 * BUIDL fund. This is all that a program needs to call a contract that uses Porthole.
 *
 *     npm run example
 */
import { readFile } from "node:fs/promises";
import { Address, hash, Operation } from "@stellar/stellar-sdk";
import { fromHex } from "../packages/kit/src/bytes.ts";
import { formatAmount } from "../packages/kit/src/format.ts";
import { mainnet } from "../packages/kit/src/networks.ts";
import { Porthole } from "../packages/kit/src/porthole.ts";
import * as codec from "../packages/kit/src/scval.ts";
import { LiveEthereum } from "../packages/kit/src/source.ts";
import { create, done, newStellar, readDeployments, root } from "./common.ts";

const { chains } = await readDeployments();
const stellar = newStellar();
const wasm = await readFile(new URL("wasm/examples/fund_size.wasm", root));
done("upload the example", await stellar.perform(Operation.uploadContractWasm({ wasm })));
const contract = await create(stellar, "create it", hash(wasm), [Address.fromString(chains.mainnet.porthole).toScVal()]);

// The same question as in the contract, to find out what must be proven.
const token = fromHex("0x7712c34205737192402172409a8F7ccef8aA2AEc");
const question = { from: new Uint8Array(20), to: token, data: fromHex("0x18160ddd"), gas: 1_000_000n };
const porthole = new Porthole(stellar, new LiveEthereum(mainnet), chains.mainnet);
const { evidence, answer } = await porthole.ask(question);
if (!answer) throw new Error("Porthole refuses the question");

const receipt = await stellar.send({
  contract,
  method: "size",
  args: [
    codec.bytesN(20).encode(token),
    codec.vec(codec.update).encode(evidence.updates),
    codec.u64.encode(evidence.block),
    codec.proof.encode(evidence.proof),
  ],
});
const size = done("ask for the size of BUIDL", receipt).value!;
if (size.type !== "scvU256") throw new Error("the example answers something else");
const { hiHi, hiLo, loHi, loLo } = size.u256;
const amount = [hiHi, hiLo, loHi, loLo].reduce((sum, part) => (sum << 64n) | BigInt(part.toString()), 0n);
console.log(`\nBUIDL on Ethereum holds ${formatAmount(amount, 6)} dollars, says ${contract}`);
