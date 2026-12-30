/** Asks Ethereum contracts questions through the Porthole contract. */
import { Address, xdr } from "@stellar/stellar-sdk";
import { batches, type ClientState } from "./beacon/index.ts";
import { toHex } from "./bytes.ts";
import { Refusal } from "./errors.ts";
import * as codec from "./scval.ts";
import type { EthereumSource, GrowingProof } from "./source.ts";
import type { StateBlock } from "./state.ts";
import type { Invocation, Receipt, Run, Stellar } from "./stellar.ts";
import type { Answer, Block, Call, Missing, Proof, Update } from "./types.ts";

/** One chain's contracts on Stellar. */
export interface PortholeAddresses {
  ethereum: string;
  porthole: string;
}

/** Everything a call needs besides itself. */
export interface Evidence {
  updates: Update[];
  /** Number of the block that the proof is about. */
  block: bigint;
  proof: Proof;
}

export interface Reply {
  answer: Answer | null;
  run: Run;
  evidence: Evidence;
  /** How many of the 512 validators signed the block. */
  signers: number;
  /** Which ones, a bit for each. Null if the light client knew the block already. */
  participation: Uint8Array | null;
}

/** What Ethereum nodes allow a call by default is more; this is what a transaction may use. */
export const DEFAULT_GAS = 1n << 24n;
/** Blocks are final after 13 to 20 minutes. */
export const DEFAULT_MAX_AGE = 30n * 60n;
/** So many fit in one transaction together with a call: those of a day and of the last minutes. */
const MOST_UPDATES = 2;
/** A proof that is still incomplete after this many rounds has another problem. */
const MAX_ROUNDS = 40;

/** The key of a saved code, see `contracts/porthole/src/codes.rs`. */
const codePart = codec.struct<{ hash: Uint8Array; part: number }>({ hash: codec.bytesN(32), part: codec.u32 });

export class Porthole<S extends Stellar = Stellar> {
  readonly stellar: S;
  readonly source: EthereumSource;
  readonly addresses: PortholeAddresses;

  constructor(stellar: S, source: EthereumSource, addresses: PortholeAddresses) {
    this.stellar = stellar;
    this.source = source;
    this.addresses = addresses;
  }

  /** The newest block the light client knows. */
  async latest(): Promise<Block> {
    return codec.block.decode(await this.#read(this.addresses.ethereum, "latest"));
  }

  async clientState(latest?: Block): Promise<ClientState> {
    const { beaconSlot } = latest ?? (await this.latest());
    const committees = codec.vec(codec.u64).decode(await this.#read(this.addresses.ethereum, "committees"));
    return { beaconSlot, newestCommittee: committees.at(-1)! };
  }

  async #read(contract: string, method: string): Promise<xdr.ScVal> {
    const run = await this.stellar.simulate({ contract, method, args: [] });
    if (!run.value) throw new Error(`${method} failed: ${run.failure?.detail}`);
    return run.value;
  }

  /**
   * What `update_and_call` needs to answer `call` about the newest final block. With `whole`, also
   * what the contracts know already: the newest update and codes that are saved.
   */
  async gather(
    call: Call,
    { whole = false }: { whole?: boolean } = {},
  ): Promise<{ evidence: Evidence; growing: GrowingProof; signers: number }> {
    let latest = await this.latest();
    let updates = await this.#news(latest, whole);
    if (updates.length > MOST_UPDATES) {
      // Nobody has updated the client for days. That takes transactions of its own.
      if (!this.stellar.canSend) throw new Refusal("LightClientBehind");
      await this.follow();
      latest = await this.latest();
      updates = await this.#news(latest, whole);
    }
    // An update may bring nothing but a committee, with a block that is older than the latest.
    const newest = updates.findLast(({ finalized }) => finalized.slot >= latest.beaconSlot);
    const block = newest ? stateBlock(newest.execution.header) : latest;
    const growing = await this.source.proof(call, block, async (hashes) => (whole ? [] : this.storedCodes(hashes)));
    const signers = newest ? countBits(newest.participation) : latest.signers;
    return { evidence: { updates, block: block.number, proof: growing.proof() }, growing, signers };
  }

  async #news(latest: Block, whole: boolean): Promise<Update[]> {
    const { beaconSlot, newestCommittee } = await this.clientState(latest);
    return this.source.updates({ beaconSlot: whole ? beaconSlot - 1n : beaconSlot, newestCommittee });
  }

  /** The question as a call of the contract. */
  invocation(call: Call, { updates, block, proof }: Evidence, maxAge = DEFAULT_MAX_AGE): Invocation {
    return {
      contract: this.addresses.porthole,
      method: "update_and_call",
      args: [
        codec.vec(codec.update).encode(updates),
        codec.u64.encode(block),
        codec.call.encode(call),
        codec.proof.encode(proof),
        codec.u64.encode(maxAge),
      ],
    };
  }

  /** Answers without a transaction, by a simulation of the contract. */
  async ask(call: Call, maxAge = DEFAULT_MAX_AGE): Promise<Reply> {
    const { evidence, growing, signers } = await this.gather(call);
    const run = await complete(evidence, growing, () =>
      this.stellar.simulate(this.invocation(call, evidence, maxAge)),
    );
    const participation = evidence.updates.at(-1)?.participation ?? null;
    return { answer: run.value && this.decode(run), run, evidence, signers, participation };
  }

  /** The answer in a run that did not fail. */
  decode(run: Run): Answer {
    if (!run.value) throw new Error(`there is no answer: ${run.failure?.detail}`);
    return codec.answer.decode(run.value);
  }

  /** The same with evidence at hand, for example some that was tampered with. */
  async askWith(call: Call, evidence: Evidence, maxAge = DEFAULT_MAX_AGE): Promise<Run> {
    return this.stellar.simulate(this.invocation(call, evidence, maxAge));
  }

  /** Answers in a transaction. The light client keeps the updates, for everybody. */
  async record(call: Call, evidence: Evidence, maxAge = DEFAULT_MAX_AGE): Promise<Receipt> {
    return this.stellar.send(this.invocation(call, evidence, maxAge));
  }

  /** Brings the light client up to date, with no transaction if it is already. */
  async follow(): Promise<Receipt[]> {
    const receipts: Receipt[] = [];
    for (const updates of batches(await this.source.updates(await this.clientState()))) {
      const args = [codec.vec(codec.update).encode(updates)];
      const receipt = await this.stellar.send({ contract: this.addresses.ethereum, method: "update", args });
      if (receipt.failure) throw new Error(`the light client refused news: ${receipt.failure.name}`);
      receipts.push(receipt);
    }
    return receipts;
  }

  /** Those of the code hashes that are saved in the contract. */
  async storedCodes(hashes: Uint8Array[]): Promise<Uint8Array[]> {
    const names = new Map(hashes.map((hash) => [this.#codeKey(hash).toXdr("base64"), hash]));
    const found = await this.stellar.entries([...names.keys()].map((key) => xdr.LedgerKey.fromXdr(key, "base64")));
    return found.flatMap(({ data }) => {
      if (data.type !== "contractData") return [];
      const { contract, key, durability } = data.contractData;
      const name = xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({ contract, key, durability }));
      return names.get(name.toXdr("base64")) ?? [];
    });
  }

  /** Where the contract keeps the first part of a code. */
  #codeKey(hash: Uint8Array): xdr.LedgerKey {
    return xdr.LedgerKey.contractData(
      new xdr.LedgerKeyContractData({
        contract: Address.fromString(this.addresses.porthole).toScAddress(),
        key: codePart.encode({ hash, part: 0 }),
        durability: xdr.ContractDataDurability.persistent,
      }),
    );
  }

  storeCode(code: Uint8Array): Promise<Receipt> {
    return this.stellar.send({
      contract: this.addresses.porthole,
      method: "store_code",
      args: [codec.bytes.encode(code)],
    });
  }
}

/** Repeats a run, adding what the contract says is missing, until it lacks nothing. */
export async function complete(evidence: Evidence, growing: GrowingProof, attempt: () => Promise<Run>): Promise<Run> {
  for (let round = 0; ; round++) {
    const run = await attempt();
    const missing = run.failure ? missingItem(run) : null;
    if (!missing || round === MAX_ROUNDS) return run;
    await growing.addMissing(missing);
    evidence.proof = growing.proof();
  }
}

function missingItem(run: Run): Missing | null {
  if (!run.failure || !/^(Account|Storage|Code)NotProven$/.test(run.failure.name)) return null;
  const event = run.events.findLast(({ topics }) => {
    const name = topics[0];
    return name?.type === "scvSymbol" && name.sym.toString() === "missing";
  });
  return event ? codec.missing.decode(event.topics, event.data) : null;
}

/** Number and state root of a block, from the RLP of its header. */
export function stateBlock(header: Uint8Array): StateBlock {
  const fields = rlpItems(header);
  const [stateRoot, number] = [fields[3], fields[8]];
  if (stateRoot?.length !== 32 || !number) throw new Error("not a block header");
  return { stateRoot, number: number.length === 0 ? 0n : BigInt(toHex(number)) };
}

/** The items of an RLP list of byte strings. */
function rlpItems(list: Uint8Array): Uint8Array[] {
  const items: Uint8Array[] = [];
  const [start, end] = rlpBounds(list, 0);
  for (let position = start; position < end; ) {
    const [from, to] = rlpBounds(list, position);
    items.push(list.slice(from, to));
    position = to;
  }
  return items;
}

/** Where the content of the item at `position` starts and ends. */
function rlpBounds(bytes: Uint8Array, position: number): [number, number] {
  const prefix = bytes[position]!;
  if (prefix < 0x80) return [position, position + 1];
  const short = prefix < 0xc0 ? 0x80 : 0xc0;
  const length = prefix - short;
  if (length < 56) return [position + 1, position + 1 + length];
  const start = position + 1 + (length - 55);
  return [start, start + Number(BigInt(toHex(bytes.slice(position + 1, start))))];
}

export function countBits(bytes: Uint8Array): number {
  let count = 0;
  for (let byte of bytes) for (; byte; byte &= byte - 1) count++;
  return count;
}
