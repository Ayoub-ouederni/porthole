/** What a light client contract needs from Ethereum, fetched from public endpoints. */
import { fromHex } from "../bytes.ts";
import { periodAt, withSchedule, type Network } from "../networks.ts";
import { update as updateCodec } from "../scval.ts";
import type { Checkpoint, Committee, Update } from "../types.ts";
import { beaconGet } from "./http.ts";
import {
  blockRoot,
  bootstrap,
  bringsCommittee,
  CommitteeKeys,
  finalityUpdate,
  periodUpdates,
  toCheckpoint,
  toUpdate,
  type ApiUpdate,
} from "./lightclient.ts";

export * from "./lightclient.ts";
export { executionBlock, headerRlp, type RpcBlock } from "./execution.ts";

/** What the kit needs to know about a deployed client: `latest().beacon_slot`, and the last of
 * `committees()`, the newest sync period whose committee it knows. */
export interface ClientState {
  beaconSlot: bigint;
  newestCommittee: bigint;
}

const SCHEDULE_LIFETIME_MS = 60 * 60 * 1000;
const schedules = new Map<string, { network: Promise<Network>; until: number }>();

/** `network` with the fork dates that its nodes know now. Fails if none answers. */
export async function withCurrentForks(network: Network): Promise<Network> {
  const { data } = await beaconGet<{ data: { current_version: string; epoch: string }[] }>(
    network.beaconApis,
    "/eth/v1/config/fork_schedule",
  );
  return withSchedule(network, data.map((fork) => ({ version: fromHex(fork.current_version), epoch: BigInt(fork.epoch) })));
}

/** The same, asked once an hour, or with the dates the kit assumes if no node answers. */
export function scheduled(network: Network): Promise<Network> {
  const known = schedules.get(network.name);
  if (known && known.until > Date.now()) return known.network;
  const answer = withCurrentForks(network).catch(() => network);
  schedules.set(network.name, { network: answer, until: Date.now() + SCHEDULE_LIFETIME_MS });
  return answer;
}

/**
 * The shortest list of updates that brings a client in `state` to the newest finalized block:
 * one update per period it has not reached, each bringing the committee of the next period,
 * then the newest finality update. Empty if the client is up to date.
 *
 * If nothing was final during a period, its update shows a committee that is not final either.
 * The contract takes it if the newest header it relies on is more than a period old, which is so
 * for every period that is over.
 */
export async function updatesSince(assumed: Network, state: ClientState): Promise<Update[]> {
  const network = await scheduled(assumed);
  const finality = await finalityUpdate(network);
  const now = periodAt(BigInt(finality.signature_slot));
  if (now < periodAt(state.beaconSlot)) throw new Error("the beacon API is behind the client");
  const first = state.newestCommittee;
  // The committee that signs in period p comes with the update of period p - 1.
  const updates = await periodUpdates(network, (first < now ? first : now) - 1n, now - 1n);
  const signers = (signing: bigint) => {
    const previous = updates.get(signing - 1n);
    if (!previous?.next_sync_committee) throw new Error(`no committee for period ${signing}`);
    return new CommitteeKeys(previous.next_sync_committee);
  };

  const list: Update[] = [];
  let reached = state.beaconSlot;
  for (let signing = first; signing < now; signing++) {
    const update = updates.get(signing)!;
    if (!bringsCommittee(update, signing)) {
      throw new Error(`the best update of period ${signing} cannot bring the next committee`);
    }
    list.push(await toUpdate(network, update, signers(signing), true));
    reached = maxSlot(reached, update);
  }
  if (BigInt(finality.finalized_header.beacon.slot) > reached) {
    list.push(await toUpdate(network, finality, signers(now), false));
  }
  return list;
}

/** Stellar's limits for one transaction, less room for the envelope, footprint and signature. */
export const TRANSACTION_LIMITS = { bytes: 120_000, instructions: 360_000_000 };

/**
 * Instructions an update costs the contract, from `tests/budget.rs` on the compiled contract:
 * about 33 million, and 0.27 million more for each member that did not sign.
 */
export const instructionsOf = (update: Update): number => 34_000_000 + 270_000 * update.absent.length;

/**
 * `updates` cut into consecutive lists that each fit in one transaction. On mainnet about ten
 * updates fit, held back by instructions; with many absent signers, size runs out first.
 */
export function batches(updates: Update[], limits = TRANSACTION_LIMITS): Update[][] {
  const out: Update[][] = [];
  let bytes = 0;
  let instructions = 0;
  for (const update of updates) {
    const size = updateCodec.encode(update).toXdr().length;
    const cost = instructionsOf(update);
    if (size > limits.bytes || cost > limits.instructions) throw new Error("an update does not fit in a transaction");
    if (out.length === 0 || bytes + size > limits.bytes || instructions + cost > limits.instructions) {
      out.push([]);
      bytes = 0;
      instructions = 0;
    }
    out.at(-1)!.push(update);
    bytes += size;
    instructions += cost;
  }
  return out;
}

const maxSlot = (slot: bigint, update: ApiUpdate): bigint => {
  const finalized = BigInt(update.finalized_header.beacon.slot);
  return finalized > slot ? finalized : slot;
};

/** The validators of a sync period, as a beacon node names them. */
export async function committeeOf(network: Network, period: bigint): Promise<Committee> {
  const update = (await periodUpdates(network, period - 1n, period - 1n)).get(period - 1n);
  if (!update?.next_sync_committee) throw new Error(`no node names the committee of period ${period}`);
  return new CommitteeKeys(update.next_sync_committee).committee;
}

/** A checkpoint at the newest finalized block. */
export async function latestCheckpoint(assumed: Network): Promise<Checkpoint> {
  const network = await scheduled(assumed);
  const finality = await finalityUpdate(network);
  return toCheckpoint(network, await bootstrap(network, blockRoot(finality.finalized_header.beacon)));
}

/** A checkpoint at the block that the best update of `period` finalized. */
export async function checkpointOfPeriod(assumed: Network, period: bigint): Promise<Checkpoint> {
  const network = await scheduled(assumed);
  const update = (await periodUpdates(network, period, period)).get(period)!;
  return toCheckpoint(network, await bootstrap(network, blockRoot(update.finalized_header.beacon)));
}
