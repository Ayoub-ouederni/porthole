/** Where the kit gets Ethereum's data from: public servers, or a recording. */
import { keccak_256 } from "@noble/hashes/sha3.js";
import { updatesSince, type ClientState } from "./beacon/index.ts";
import { equal } from "./bytes.ts";
import type { Network } from "./networks.ts";
import { ProofBuilder, serverAnswer, type ServerAnswer, type StateBlock, type StoredCodes } from "./state.ts";
import type { Call, Missing, Proof, Update } from "./types.ts";

/** A proof that can still grow. */
export interface GrowingProof {
  proof(): Proof;
  addMissing(missing: Missing): Promise<void>;
}

export interface EthereumSource {
  /** What a light client in this state has not seen yet. */
  updates(state: ClientState): Promise<Update[]>;
  proof(call: Call, block: StateBlock, stored: StoredCodes): Promise<GrowingProof>;
  /** What an Ethereum server says, or null if the recording does not know. */
  serverAnswer(call: Call, block: bigint): Promise<ServerAnswer | null>;
}

/** `proof` without the codes that the contract has saved. */
export async function leaveOut({ nodes, codes }: Proof, stored: StoredCodes): Promise<Proof> {
  const hashes = codes.map((code) => keccak_256(code));
  const storedCodes = await stored(hashes);
  const isStored = (hash: Uint8Array) => storedCodes.some((other) => equal(hash, other));
  return { nodes, codes: codes.filter((_, index) => !isStored(hashes[index]!)), storedCodes };
}

export class LiveEthereum implements EthereumSource {
  readonly network: Network;

  constructor(network: Network) {
    this.network = network;
  }

  updates(state: ClientState): Promise<Update[]> {
    return updatesSince(this.network, state);
  }

  async proof(call: Call, block: StateBlock, stored: StoredCodes): Promise<GrowingProof> {
    const builder = new ProofBuilder(this.network, block, stored);
    await builder.addCall(call);
    return builder;
  }

  serverAnswer(call: Call, block: bigint): Promise<ServerAnswer | null> {
    return serverAnswer(this.network, call, block);
  }
}

export interface RecordedCall {
  to: Uint8Array;
  /** Null if the proof is good for any question to this contract, as it is for a Safe's owners. */
  data: Uint8Array | null;
  /** With all codes, saved or not. */
  proof: Proof;
  answer: ServerAnswer | null;
}

export interface EthereumRecording {
  updates: Update[];
  calls: RecordedCall[];
}

export class RecordedEthereum implements EthereumSource {
  readonly #recording: EthereumRecording;

  constructor(recording: EthereumRecording) {
    this.#recording = recording;
  }

  async updates({ beaconSlot }: ClientState): Promise<Update[]> {
    return this.#recording.updates.filter((update) => update.finalized.slot > beaconSlot);
  }

  #find(call: Call): RecordedCall | undefined {
    return this.#recording.calls.find(({ to, data }) => equal(to, call.to) && (!data || equal(data, call.data)));
  }

  async proof(call: Call, _block: StateBlock, stored: StoredCodes): Promise<GrowingProof> {
    const recorded = this.#find(call);
    if (!recorded) throw new Error("This question was not recorded. It needs the network.");
    // The recording has all codes.
    const proof = await leaveOut(recorded.proof, stored);
    return {
      proof: () => proof,
      addMissing: () => Promise.reject(new Error("The recording lacks something that this question needs.")),
    };
  }

  async serverAnswer(call: Call): Promise<ServerAnswer | null> {
    return this.#find(call)?.answer ?? null;
  }
}
