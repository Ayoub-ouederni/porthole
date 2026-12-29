/** Copies the part of Stellar's ledger that some calls need, so that they can be replayed offline. */
import { xdr } from "@stellar/stellar-sdk";
import type { Snapshot } from "../packages/kit/src/recorded.ts";
import type { LiveStellar, Run } from "../packages/kit/src/stellar.ts";

/** Stellar's limits for one transaction, and lifetimes in ledgers, on the test network. */
const LIMITS = { maxInstructions: 400_000_000, maxMemory: 41_943_040 };
const LIFETIMES = { baseReserve: 5_000_000, minTemporaryTtl: 720, minPersistentTtl: 120_960, maxTtl: 3_110_400 };

const setting = (id: "Cpu" | "Memory") =>
  xdr.LedgerKey.configSetting(
    new xdr.LedgerKeyConfigSetting({
      configSettingId:
        id === "Cpu"
          ? xdr.ConfigSettingId.configSettingContractCostParamsCpuInstructions
          : xdr.ConfigSettingId.configSettingContractCostParamsMemoryBytes,
    }),
  );

const entryXdr = (data: xdr.LedgerEntryData): string =>
  new xdr.LedgerEntry({ lastModifiedLedgerSeq: 0, data, ext: xdr.LedgerEntryExt.v0() }).toXdr("base64");

/** Everything that `runs` looked at, as it is now. */
export async function takeSnapshot(stellar: LiveStellar, runs: Run[], extra: xdr.LedgerKey[] = []): Promise<Snapshot> {
  const names = new Set([...runs.flatMap((run) => run.footprint), ...extra].map((key) => key.toXdr("base64")));
  const keys = [...names].map((name) => xdr.LedgerKey.fromXdr(name, "base64"));
  const { sequence, timestamp } = await stellar.now();
  const entries = await stellar.entries(keys);
  const costs = async (id: "Cpu" | "Memory") => {
    const [entry] = await stellar.entries([setting(id)]);
    if (entry?.data.type !== "configSetting") throw new Error("Stellar does not tell its costs");
    return entry.data.configSetting.toXdr("base64");
  };
  return {
    passphrase: stellar.passphrase,
    ledger: { protocol: 30, sequence, timestamp: Number(timestamp), ...LIFETIMES },
    ...LIMITS,
    cpuCosts: await costs("Cpu"),
    memoryCosts: await costs("Memory"),
    entries: entries.map(({ data, liveUntil }) => [entryXdr(data), liveUntil]),
  };
}
