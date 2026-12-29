/**
 * The Ethereum networks Porthole follows. The contract's `Config` takes no fork dates; the kit
 * needs them only to name the fork of each header it sends. It asks the network for them, because
 * they can move after this was written; those below are what it assumes if nobody answers.
 */
import { equal, fromHex } from "./bytes.ts";
import type { Config, Fork } from "./types.ts";

export interface KitFork {
  name: string;
  /** First epoch, as scheduled when this kit was written. */
  epoch: bigint;
  layout: Fork;
}

export interface Network {
  name: "mainnet" | "sepolia";
  chainId: bigint;
  genesisTime: bigint;
  genesisValidatorsRoot: Uint8Array;
  /** Oldest first, from the oldest fork a checkpoint may still be in. */
  forks: KitFork[];
  /** After this long without a newer block, a client stops for good. */
  maxAge: bigint;
  /** Public, keyless, answer browsers (CORS). Tried in order. */
  beaconApis: string[];
  executionRpcs: string[];
}

/** Generalized indices from consensus-specs v1.7.3, `light-client/sync-protocol.md`. */
const fuluLayout = { finalizedRoot: 169, currentCommittee: 86, nextCommittee: 87, blockHash: 812 };
const gloasLayout = { finalizedRoot: 735, currentCommittee: 2945, nextCommittee: 2946, blockHash: 2856 };

const DAY = 24n * 60n * 60n;

export const SECONDS_PER_SLOT = 12n;
export const SLOTS_PER_EPOCH = 32n;
export const SLOTS_PER_PERIOD = 8192n;

export const mainnet: Network = {
  name: "mainnet",
  chainId: 1n,
  genesisTime: 1606824023n,
  genesisValidatorsRoot: fromHex("0x4b363db94e286120d76eb905340fdd4e54bfe9f06bf33ff6cf5ad27f511bfe95"),
  forks: [
    { name: "fulu", epoch: 411392n, layout: { version: fromHex("0x06000000"), ...fuluLayout } },
    // Glamsterdam, scheduled for 26 January 2027.
    { name: "gloas", epoch: 505600n, layout: { version: fromHex("0x07000000"), ...gloasLayout } },
  ],
  maxAge: 14n * DAY,
  beaconApis: ["https://ethereum-beacon-api.publicnode.com", "https://lodestar-mainnet.chainsafe.io"],
  executionRpcs: [
    "https://ethereum-rpc.publicnode.com",
    "https://eth.drpc.org",
    "https://1.rpc.thirdweb.com",
    "https://1rpc.io/eth",
  ],
};

export const sepolia: Network = {
  name: "sepolia",
  chainId: 11155111n,
  genesisTime: 1655733600n,
  genesisValidatorsRoot: fromHex("0xd8ea171f3c94aea21ebc42a1ed61052acf3f9209c00e4efbaaddac09ed9b8078"),
  forks: [
    { name: "fulu", epoch: 272640n, layout: { version: fromHex("0x90000075"), ...fuluLayout } },
    { name: "gloas", epoch: 353024n, layout: { version: fromHex("0x90000076"), ...gloasLayout } },
  ],
  maxAge: 14n * DAY,
  beaconApis: ["https://ethereum-sepolia-beacon-api.publicnode.com", "https://lodestar-sepolia.chainsafe.io"],
  // 1rpc.io leaves out the Amsterdam header fields, so headers rebuilt from it do not hash right.
  executionRpcs: [
    "https://ethereum-sepolia-rpc.publicnode.com",
    "https://sepolia.drpc.org",
    "https://11155111.rpc.thirdweb.com",
  ],
};

export const networks = { mainnet, sepolia } as const;

/** What a contract for `network` is deployed with. */
export function contractConfig(network: Network): Config {
  return {
    chainId: network.chainId,
    genesisTime: network.genesisTime,
    genesisValidatorsRoot: network.genesisValidatorsRoot,
    forks: network.forks.map((fork) => fork.layout),
    maxAge: network.maxAge,
  };
}

/** `network` with the dates of `schedule`. A fork that is not in the schedule has no date yet. */
export function withSchedule(network: Network, schedule: { version: Uint8Array; epoch: bigint }[]): Network {
  const forks = network.forks.map((fork) => {
    const scheduled = schedule.find(({ version }) => equal(version, fork.layout.version));
    return { ...fork, epoch: scheduled?.epoch ?? NEVER };
  });
  return { ...network, forks };
}

/** What Ethereum's nodes write for a date that is not set. */
const NEVER = (1n << 64n) - 1n;

/** Position in `Config::forks` of the fork of `slot`, by the kit's schedule. */
export function forkAt(network: Network, slot: bigint): number {
  const epoch = slot / SLOTS_PER_EPOCH;
  const index = network.forks.findLastIndex((fork) => fork.epoch <= epoch);
  if (index < 0) throw new Error(`slot ${slot} is older than the forks of ${network.name}`);
  return index;
}

export const periodAt = (slot: bigint): bigint => slot / SLOTS_PER_PERIOD;

/** The slot the clock of `network` shows at `unixSeconds`. */
export const slotAt = (network: Network, unixSeconds: bigint): bigint =>
  (unixSeconds - network.genesisTime) / SECONDS_PER_SLOT;
