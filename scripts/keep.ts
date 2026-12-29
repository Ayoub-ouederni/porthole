/**
 * Keeps the contracts of `deployments.json` usable: brings both light clients up to date and
 * renews what Stellar would otherwise archive. Anybody can do this; GitHub does it every day.
 *
 *     npm run keep
 */
import { pathToFileURL } from "node:url";
import { Address, Operation, SorobanDataBuilder, xdr } from "@stellar/stellar-sdk";
import { fromHex } from "../packages/kit/src/bytes.ts";
import type { Deployments } from "../packages/kit/src/deployments.ts";
import { networks } from "../packages/kit/src/networks.ts";
import { Porthole } from "../packages/kit/src/porthole.ts";
import { demoSafe } from "../packages/kit/src/questions.ts";
import { SafeAccounts } from "../packages/kit/src/safe.ts";
import { LiveEthereum } from "../packages/kit/src/source.ts";
import type { LiveStellar } from "../packages/kit/src/stellar.ts";
import { done, newStellar, readDeployments } from "./common.ts";

/** 180 days are the longest that Stellar allows. Less a day, because time goes on. */
const LEDGERS_PER_DAY = 17_280;
const LONGEST = 179 * LEDGERS_PER_DAY;
const RENEW_BELOW = 150 * LEDGERS_PER_DAY;

const codeKey = (wasmHash: string) =>
  xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: fromHex(wasmHash) }));

const instanceKey = (contract: string) =>
  xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: Address.fromString(contract).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent,
    }),
  );

export async function keep(deployments: Deployments, stellar: LiveStellar): Promise<void> {
  const { chains } = deployments;
  for (const name of ["mainnet", "sepolia"] as const) {
    const receipts = await new Porthole(stellar, new LiveEthereum(networks[name]), chains[name]).follow();
    for (const receipt of receipts) done(`${name}: update the light client`, receipt);
    if (receipts.length === 0) console.log(`${name}: the light client is up to date`);
  }

  const sepolia = new Porthole(stellar, new LiveEthereum(networks.sepolia), chains.sepolia);
  const account = await new SafeAccounts(sepolia, chains.sepolia.registry).address(fromHex(demoSafe.address));
  const contracts = [deployments.precompiles, account, ...Object.values(chains).flatMap((chain) => Object.values(chain))];
  const { sequence } = await stellar.now();
  const keys = [...contracts.map(instanceKey), ...Object.values(deployments.wasm).map(codeKey)];
  const lives = await Promise.all(keys.map(async (key) => ({ key, entry: (await stellar.entries([key]))[0] })));
  const old = lives.filter(({ entry }) => {
    if (!entry) throw new Error("a contract is gone. The test network was probably reset: npm run deploy");
    return entry.liveUntil !== null && entry.liveUntil < sequence + RENEW_BELOW;
  });
  if (old.length === 0) return console.log("every contract lives for at least 150 more days");
  // One by one, because the rent of all together is more than a transaction may cost.
  const worker = async () => {
    const own = newStellar();
    for (let next; (next = old.pop()); ) {
      const footprint = new SorobanDataBuilder().setReadOnly([next.key]).build();
      const extend = Operation.extendFootprintTtl({ extendTo: LONGEST });
      done("renew an entry for 179 days", await own.perform(extend, { footprint }));
    }
  };
  await Promise.all([worker(), worker(), worker()]);
}

if (import.meta.url === pathToFileURL(process.argv[1]!).href) await keep(await readDeployments(), newStellar());
