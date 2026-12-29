/**
 * Checks that the contracts on Stellar are the ones in this repository.
 *
 *     npm run verify
 *
 * Stellar names a contract's code by its SHA-256. So this hashes the files in `wasm/`, asks the
 * network which code each contract has, and reads back how the contracts are connected. To check
 * that `wasm/` comes from the source, run `npm run build:contracts`: git shows no difference.
 *
 * Whoever deployed a light client chose its settings and the block it starts from, and could have
 * chosen a chain of their own. So this also compares the settings with those in this repository, and
 * the validators and the newest block it trusts with what public Ethereum nodes say.
 */
import { readFile } from "node:fs/promises";
import { Address, hash, xdr } from "@stellar/stellar-sdk";
import { rpcCall } from "../packages/kit/src/beacon/http.ts";
import { fromHex, toHex } from "../packages/kit/src/bytes.ts";
import { CommitteeKeys, periodUpdates, withCurrentForks } from "../packages/kit/src/beacon/index.ts";
import { contractConfig, networks, type Network } from "../packages/kit/src/networks.ts";
import { demoSafe } from "../packages/kit/src/questions.ts";
import * as codec from "../packages/kit/src/scval.ts";
import type { Committee, Config } from "../packages/kit/src/types.ts";
import { LiveStellar } from "../packages/kit/src/stellar.ts";
import { readDeployments, root } from "./common.ts";

const deployments = await readDeployments();
const stellar = new LiveStellar(deployments);
let wrong = 0;

/** See `contracts/ethereum/src/forks.rs`. */
const boundary = codec.struct<{ before: bigint; after: bigint }>({ before: codec.u64, after: codec.u64 });
/** Long values are printed by their hash. */
const short = (value: Uint8Array) => `SHA-256 ${toHex(hash(Buffer.from(value))).slice(2, 18)}`;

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

/** The validators that `client` trusts for a sync period, read from its storage. */
async function trustedCommittee(client: string, period: bigint): Promise<Committee> {
  const key = new xdr.LedgerKeyContractData({
    contract: Address.fromString(client).toScAddress(),
    key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Committee"), codec.u64.encode(period)]),
    durability: xdr.ContractDataDurability.persistent,
  });
  const [entry] = await stellar.entries([xdr.LedgerKey.contractData(key)]);
  if (entry?.data.type !== "contractData") throw new Error(`${client} has no committee of period ${period}`);
  return codec.committee.decode(entry.data.contractData.val);
}

/** The same validators, as a beacon node names them. */
async function realCommittee(network: Network, period: bigint): Promise<Committee> {
  const update = (await periodUpdates(network, period - 1n, period - 1n)).get(period - 1n);
  if (!update?.next_sync_committee) throw new Error(`no node names the committee of period ${period}`);
  return new CommitteeKeys(update.next_sync_committee).committee;
}

const settings = (config: Config): [string, string][] => [
  ["chain", String(config.chainId)],
  ["genesis", `${toHex(config.genesisValidatorsRoot)} at ${config.genesisTime}`],
  [
    "forks",
    config.forks
      .map((fork) => [toHex(fork.version), fork.finalizedRoot, fork.currentCommittee, fork.nextCommittee, fork.blockHash])
      .map((fork) => fork.join(" "))
      .join(", "),
  ],
  ["stops without news after", `${config.maxAge} seconds`],
];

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

  const network = await withCurrentForks(networks[name]);
  const expected = settings(contractConfig(network));
  settings(codec.config.decode(await read(ethereum, "config"))).forEach(([setting, found], index) =>
    check(`${name}: ${setting}`, found, expected[index]![1]),
  );
  // The client learns between which epochs a fork began, first from its starting point.
  codec.vec(boundary).decode(await settingOf(ethereum, "Bounds")).forEach(({ before, after }, index) => {
    const { name: fork, epoch } = network.forks[index + 1]!;
    const agrees = before <= epoch && epoch <= after;
    check(`${name}: ${fork} begins`, agrees ? `epoch ${epoch}` : `epoch ${before} to ${after}`, `epoch ${epoch}`);
  });
  for (const period of codec.vec(codec.u64).decode(await read(ethereum, "committees"))) {
    const [trusted, real] = await Promise.all([trustedCommittee(ethereum, period), realCommittee(network, period)]);
    check(`${name}: validators of period ${period}`, toHex(trusted.keysRoot), toHex(real.keysRoot));
    check(`${name}: sum of their keys`, short(trusted.aggregate), short(real.aggregate));
  }
  const { number, hash } = codec.block.decode(await read(ethereum, "latest"));
  const servers = network.executionRpcs;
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
