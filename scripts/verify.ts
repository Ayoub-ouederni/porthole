/**
 * Checks that the contracts on Stellar are the ones in this repository.
 *
 *     npm run verify
 *
 * Stellar names a contract's code by its SHA-256. So this hashes the files in `wasm/`, asks the
 * network which code each contract has, and reads back how the contracts are connected. To check
 * that `wasm/` comes from the source, run `npm run build:contracts`: git shows no difference.
 */
import { readFile } from "node:fs/promises";
import { Address, hash, xdr } from "@stellar/stellar-sdk";
import { rpcCall } from "../packages/kit/src/beacon/http.ts";
import { fromHex, toHex } from "../packages/kit/src/bytes.ts";
import { contractConfig, networks } from "../packages/kit/src/networks.ts";
import { demoSafe } from "../packages/kit/src/questions.ts";
import * as codec from "../packages/kit/src/scval.ts";
import { LiveStellar } from "../packages/kit/src/stellar.ts";
import { readDeployments, root } from "./common.ts";

const deployments = await readDeployments();
const stellar = new LiveStellar(deployments);
let wrong = 0;

function check(what: string, found: string, expected: string): void {
  const right = found === expected;
  if (!right) wrong++;
  console.log(`${right ? "ok   " : "WRONG"} ${what.padEnd(44)} ${found}${right ? "" : `, not ${expected}`}`);
}

async function read(contract: string, method: string, args: xdr.ScVal[] = []): Promise<xdr.ScVal> {
  const run = await stellar.simulate({ contract, method, args });
  if (!run.value) throw new Error(`${contract} does not answer ${method}: ${run.failure?.detail}`);
  return run.value;
}

const addressAt = async (contract: string, method: string, args?: xdr.ScVal[]) =>
  Address.fromScVal(await read(contract, method, args)).toString();

/** A contract as the ledger has it: which code it runs, and what its constructor saved. */
async function instanceOf(contract: string): Promise<xdr.ScContractInstance | null> {
  const key = new xdr.LedgerKeyContractData({
    contract: Address.fromString(contract).toScAddress(),
    key: xdr.ScVal.scvLedgerKeyContractInstance(),
    durability: xdr.ContractDataDurability.persistent,
  });
  const [entry] = await stellar.entries([xdr.LedgerKey.contractData(key)]);
  if (entry?.data.type !== "contractData") return null;
  const { val } = entry.data.contractData;
  return val.type === "scvContractInstance" ? val.instance : null;
}

async function codeOf(contract: string): Promise<string> {
  const executable = (await instanceOf(contract))?.executable;
  if (!executable) return "no contract";
  return executable.type === "contractExecutableWasm" ? toHex(executable.wasmHash.toBytes()).slice(2) : executable.type;
}

async function settingOf(contract: string, name: string): Promise<xdr.ScVal> {
  const storage = (await instanceOf(contract))?.storage ?? [];
  const wanted = xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(name)]).toXdr("base64");
  const found = storage.find(({ key }) => key.toXdr("base64") === wanted);
  if (!found) throw new Error(`${contract} has no setting ${name}`);
  return found.val;
}

const wasm = Object.fromEntries(
  await Promise.all(
    Object.keys(deployments.wasm).map(async (name) => {
      const file = await readFile(new URL(`wasm/${name}.wasm`, root));
      return [name, toHex(hash(file)).slice(2)] as const;
    }),
  ),
);
for (const [name, listed] of Object.entries(deployments.wasm)) check(`wasm/${name}.wasm`, wasm[name]!, listed);

check("precompiles", await codeOf(deployments.precompiles), wasm.porthole_precompiles!);
for (const name of ["mainnet", "sepolia"] as const) {
  const { ethereum, porthole, registry } = deployments.chains[name];
  check(`${name}: light client`, await codeOf(ethereum), wasm.porthole_ethereum!);
  check(`${name}: porthole`, await codeOf(porthole), wasm.porthole!);
  check(`${name}: safe registry`, await codeOf(registry), wasm.porthole_safe_registry!);
  check(`${name}: porthole asks this light client`, await addressAt(porthole, "ethereum"), ethereum);
  check(`${name}: porthole uses these precompiles`, await addressAt(porthole, "precompiles"), deployments.precompiles);
  const trusted = Address.fromScVal(await settingOf(registry, "Porthole")).toString();
  check(`${name}: registry trusts this porthole`, trusted, porthole);
  const accounts = codec.bytesN(32).decode(await settingOf(registry, "Account"));
  check(`${name}: registry opens these accounts`, toHex(accounts).slice(2), wasm.porthole_safe_account!);
  const config = codec.config.decode(await read(ethereum, "config"));
  const expected = contractConfig(networks[name]);
  check(`${name}: chain`, String(config.chainId), String(expected.chainId));
  check(`${name}: genesis`, toHex(config.genesisValidatorsRoot), toHex(expected.genesisValidatorsRoot));
  // Whoever deployed the light client chose where it starts. It is on the real chain if a block it
  // got to from there is Ethereum's.
  const { number, hash } = codec.block.decode(await read(ethereum, "latest"));
  const servers = networks[name].executionRpcs;
  const block = await rpcCall<{ hash: string }>(servers, "eth_getBlockByNumber", [`0x${number.toString(16)}`, false]);
  check(`${name}: block ${number}`, toHex(hash), block.hash);
}

const { porthole, registry } = deployments.chains.sepolia;
const safe = fromHex(demoSafe.address);
const account = await addressAt(registry, "address", [codec.bytesN(20).encode(safe)]);
check("the demo Safe's account", await codeOf(account), wasm.porthole_safe_account!);
check("the account obeys this Safe", toHex(codec.bytesN(20).decode(await read(account, "safe"))), toHex(safe));
check("the account trusts this porthole", await addressAt(account, "porthole"), porthole);

if (wrong > 0) throw new Error(`${wrong} things are not as this repository says`);
console.log("\nStellar runs the contracts of this repository.");
