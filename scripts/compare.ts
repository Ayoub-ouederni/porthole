/**
 * Starts a fresh light client a day back for each network, catches up with one transaction and
 * compares the block it ends on, field by field, with what public Ethereum nodes say.
 *
 *     npm run compare
 */
import { rpcCall } from "../packages/kit/src/beacon/http.ts";
import { checkpointOfPeriod, type RpcBlock } from "../packages/kit/src/beacon/index.ts";
import { fromHex, toHex } from "../packages/kit/src/bytes.ts";
import { contractConfig, networks, periodAt, slotAt, type Network } from "../packages/kit/src/networks.ts";
import { Porthole } from "../packages/kit/src/porthole.ts";
import * as codec from "../packages/kit/src/scval.ts";
import { LiveEthereum } from "../packages/kit/src/source.ts";
import type { Block } from "../packages/kit/src/types.ts";
import { create, done, newStellar, readDeployments } from "./common.ts";

const quantity = (hex: string | undefined) => String(BigInt(hex ?? 0));

/** Every field of the contract's block with what a node says. */
const compared = (block: Block, node: RpcBlock): [string, string, string][] => [
  ["number", String(block.number), quantity(node.number)],
  ["hash", toHex(block.hash), node.hash],
  ["state root", toHex(block.stateRoot), node.stateRoot],
  ["time", String(block.timestamp), quantity(node.timestamp)],
  ["fee recipient", toHex(block.feeRecipient), node.miner.toLowerCase()],
  ["gas limit", String(block.gasLimit), quantity(node.gasLimit)],
  ["base fee", String(block.baseFee), quantity(node.baseFeePerGas)],
  ["randomness", toHex(block.prevRandao), node.mixHash],
  ["rules", block.rules, node.slotNumber === undefined ? "Osaka" : "Amsterdam"],
  ["slot", String(block.slotNumber), quantity(node.slotNumber)],
];

const { wasm } = await readDeployments();

async function compare(network: Network): Promise<number> {
  const stellar = newStellar();
  const now = slotAt(network, BigInt(Math.floor(Date.now() / 1000)));
  const checkpoint = await checkpointOfPeriod(network, periodAt(now) - 1n);
  const ethereum = await create(stellar, `${network.name}: a client a day back`, fromHex(wasm.porthole_ethereum!), [
    codec.config.encode(contractConfig(network)),
    codec.checkpoint.encode(checkpoint),
  ]);
  const porthole = new Porthole(stellar, new LiveEthereum(network), { ethereum, porthole: "" });
  const before = await porthole.latest();
  for (const receipt of await porthole.follow()) done(`${network.name}: catch up`, receipt);
  const block = await porthole.latest();
  console.log(`${network.name}: ${block.number - before.number} blocks further, signed by ${block.signers} of 512`);

  let wrong = 0;
  for (const url of network.executionRpcs) {
    const node = await rpcCall<RpcBlock>([url], "eth_getBlockByHash", [toHex(block.hash), false]);
    const different = compared(block, node).filter(([, ours, theirs]) => ours !== theirs);
    for (const [field, ours, theirs] of different) console.log(`  ${field} differs: ${ours}, not ${theirs}`);
    console.log(`${network.name}: ${different.length} of 10 fields differ from ${new URL(url).host}`);
    wrong += different.length;
  }
  return wrong;
}

const wrong = await Promise.all([compare(networks.mainnet), compare(networks.sepolia)]);
if (wrong.some((count) => count > 0)) process.exitCode = 1;
