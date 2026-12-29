/**
 * Puts all of Porthole on Stellar's test network and writes the addresses to `deployments.json`.
 *
 *     npm run deploy
 *
 * No contract has an owner, so the account that deploys is worth nothing afterwards. A new one is
 * made every time, with free coins, and forgotten.
 */
import { readFile, writeFile } from "node:fs/promises";
import { Address, Asset, hash, Keypair, Operation, xdr } from "@stellar/stellar-sdk";
import { encodeCall, parseFunction, parseValue } from "../packages/kit/src/abi.ts";
import { rpcCall } from "../packages/kit/src/beacon/http.ts";
import { latestCheckpoint } from "../packages/kit/src/beacon/index.ts";
import { fromHex, toHex } from "../packages/kit/src/bytes.ts";
import { testnet, type ChainDeployment, type Deployments } from "../packages/kit/src/deployments.ts";
import { contractConfig, networks, type Network } from "../packages/kit/src/networks.ts";
import { DEFAULT_GAS, Porthole } from "../packages/kit/src/porthole.ts";
import { demoSafe, payees, questions, safeContracts } from "../packages/kit/src/questions.ts";
import { SafeAccounts, transfer } from "../packages/kit/src/safe.ts";
import * as codec from "../packages/kit/src/scval.ts";
import { LiveEthereum } from "../packages/kit/src/source.ts";
import type { LiveStellar } from "../packages/kit/src/stellar.ts";
import { create, done, newStellar, root, XLM } from "./common.ts";
import { keep } from "./keep.ts";

const xlm = Asset.native().contractId(testnet.passphrase);
/** What the demo's Safe account starts with. */
const FIRST_XLM = 5_000n * XLM;

async function upload(stellar: LiveStellar, name: string): Promise<Uint8Array> {
  const wasm = await readFile(new URL(`wasm/${name}.wasm`, root));
  const wasmHash = Uint8Array.from(hash(wasm));
  const key = xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: wasmHash }));
  if ((await stellar.entries([key])).length === 0) {
    done(`upload ${name}`, await stellar.perform(Operation.uploadContractWasm({ wasm })));
  }
  return wasmHash;
}

const contractArg = (address: string) => Address.fromString(address).toScVal();

/** Saves the codes that common questions run, so that proofs need not contain them. */
async function storeCodes(network: Network, addresses: ChainDeployment): Promise<void> {
  const porthole = new Porthole(stellar, new LiveEthereum(network), addresses);
  const codes = new Map<string, Uint8Array>();
  for (const question of questions.filter((question) => question.network === network.name)) {
    const fn = parseFunction(question.function);
    const data = encodeCall(fn, question.args.map((arg, index) => parseValue(fn.inputs[index]!, arg)));
    const call = { from: new Uint8Array(20), to: fromHex(question.contract), data, gas: DEFAULT_GAS };
    const { evidence } = await porthole.gather(call);
    for (const code of evidence.proof.codes) codes.set(toHex(code), code);
  }
  for (const address of safeContracts) {
    const code = await rpcCall<string>(network.executionRpcs, "eth_getCode", [address, "latest"]);
    if (code !== "0x") codes.set(code, fromHex(code));
  }
  const queue = [...codes.values()];
  const worker = async () => {
    const own = new Porthole(newStellar(), porthole.source, addresses);
    for (let code; (code = queue.pop()); ) {
      done(`${network.name}: save ${code.length} bytes`, await own.storeCode(code));
    }
  };
  await Promise.all([worker(), worker(), worker()]);
}

const stellar = newStellar();
const names = ["porthole_ethereum", "porthole", "porthole_precompiles", "porthole_safe_account", "porthole_safe_registry"];
const wasm = Object.fromEntries(
  await Promise.all(names.map(async (name) => [name, await upload(newStellar(), name)] as const)),
);

const precompiles = await create(stellar, "precompiles", wasm.porthole_precompiles!, []);

async function deployChain(network: Network): Promise<ChainDeployment> {
  const checkpoint = await latestCheckpoint(network);
  const ethereum = await create(stellar, `${network.name}: light client`, wasm.porthole_ethereum!, [
    codec.config.encode(contractConfig(network)),
    codec.checkpoint.encode(checkpoint),
  ]);
  const porthole = await create(stellar, `${network.name}: porthole`, wasm.porthole!, [
    contractArg(ethereum),
    contractArg(precompiles),
  ]);
  const registry = await create(stellar, `${network.name}: safe registry`, wasm.porthole_safe_registry!, [
    contractArg(porthole),
    codec.bytesN(32).encode(wasm.porthole_safe_account!),
  ]);
  return { ethereum, porthole, registry };
}

const chains = {
  mainnet: await deployChain(networks.mainnet),
  sepolia: await deployChain(networks.sepolia),
};
const deployments: Deployments = {
  ...testnet,
  deployedAt: new Date().toISOString(),
  precompiles,
  chains,
  wasm: Object.fromEntries(names.map((name) => [name, toHex(wasm[name]!).slice(2)])),
};
await writeFile(new URL("deployments.json", root), JSON.stringify(deployments, null, 2) + "\n");

async function openDemoAccount(): Promise<string> {
  const sepolia = new Porthole(stellar, new LiveEthereum(networks.sepolia), chains.sepolia);
  const accounts = new SafeAccounts(sepolia, chains.sepolia.registry);
  const safe = fromHex(demoSafe.address);
  done("open the demo Safe's account", await accounts.open(safe));
  const account = await accounts.address(safe);
  const gift = transfer(xlm, stellar.payer.publicKey(), account, FIRST_XLM);
  done("give it XLM", await stellar.send(gift));
  return account;
}

/** An account must exist before it can get XLM. */
async function openPayees(): Promise<void> {
  const key = (address: string) =>
    xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: Keypair.fromPublicKey(address).xdrAccountId() }));
  await Promise.all(
    payees.map(async ({ address }) => {
      if ((await stellar.entries([key(address)])).length === 0) await stellar.fund(address);
    }),
  );
}

const [account] = await Promise.all([
  openDemoAccount(),
  storeCodes(networks.mainnet, chains.mainnet),
  storeCodes(networks.sepolia, chains.sepolia),
  openPayees(),
]);
await keep(deployments, stellar);
console.log(`\nThe Safe's account: ${testnet.explorer}/contract/${account}`);
