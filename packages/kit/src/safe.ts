/**
 * The Stellar account of a Safe: what its owners are asked to sign, and how their signatures
 * become the approval of a Stellar call.
 */
import { Address, authorizeEntry, hash, xdr } from "@stellar/stellar-sdk";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { concat, equal, fromHex, toHex } from "./bytes.ts";
import { assetErrors, Refusal } from "./errors.ts";
import { complete, DEFAULT_GAS, type Evidence, type Porthole } from "./porthole.ts";
import * as codec from "./scval.ts";
import type { GrowingProof } from "./source.ts";
import type { Failure, Invocation, Receipt, Run } from "./stellar.ts";
import type { Call, Proof, Update } from "./types.ts";

/** An asset of a classic Stellar issuer, so that the contract can name it to the owners. */
export interface Asset {
  code: string;
  issuer: string;
}

/** The message of the contract's `request`. */
export interface Request {
  network: string;
  actions: string[];
  hash: Uint8Array;
}

/** A Stellar call that waits for the owners. */
export interface Proposal {
  account: string;
  safe: Uint8Array;
  invocation: Invocation;
  entry: xdr.SorobanAuthorizationEntry;
  /** The hash Stellar wants signed. It contains a number that is used only once. */
  payload: Uint8Array;
  /** First ledger in which the approval is worth nothing. */
  expires: number;
  assets: Asset[];
  request: Request;
  /** What the owners' wallets show, as `eth_signTypedData_v4` takes it. */
  typedData: TypedData;
  /** What each owner signs in the end: the Safe's wrapping of the hash above. */
  safeMessage: Uint8Array;
  /** The same for wallets that sign for an owner without the Safe's app. */
  safeMessageData: TypedData;
}

export interface TypedData {
  domain: Record<string, string | number>;
  types: Record<string, { name: string; type: string }[]>;
  primaryType: string;
  message: Record<string, unknown>;
}

export interface Signature {
  /** Address of the owner, 20 bytes. */
  owner: Uint8Array;
  /** `r || s || v`. */
  bytes: Uint8Array;
}

interface Approval {
  updates: Update[];
  block: bigint;
  proof: Proof;
  signatures: Uint8Array;
  assets: Asset[];
}

/** One hour of ledgers. The owners need time, and Stellar forgets the number afterwards. */
const LIFETIME = 720;
/** How far one Stellar server may be behind another, in ledgers. */
const LAG = 24;
/** Stellar counts XLM and other classic assets in 64 bits. */
const MOST = 2n ** 63n - 1n;

const text = new TextEncoder();
const keccakText = (value: string) => keccak_256(text.encode(value));

const string: codec.Codec<string> = {
  encode: (value) => xdr.ScVal.scvString(value),
  decode: (value) => {
    if (value.type !== "scvString") throw new Error(`expected a string, got ${value.type}`);
    return value.str.toString();
  },
};

const address: codec.Codec<string> = {
  encode: (value) => Address.fromString(value).toScVal(),
  decode: (value) => Address.fromScVal(value).toString(),
};

const asset = codec.struct<Asset>({ code: string, issuer: address });
const assets = codec.vec(asset);
const request = codec.struct<Request>({ network: string, actions: codec.vec(string), hash: codec.bytesN(32) });
const approval = codec.struct<Approval>({
  updates: codec.vec(codec.update),
  block: codec.u64,
  proof: codec.proof,
  signatures: codec.bytes,
  assets,
});

export class SafeAccounts {
  readonly porthole: Porthole;
  readonly registry: string;

  constructor(porthole: Porthole, registry: string) {
    this.porthole = porthole;
    this.registry = registry;
  }

  get #stellar() {
    return this.porthole.stellar;
  }

  /** The Stellar address of a Safe. It is the same before and after the account is open. */
  async address(safe: Uint8Array): Promise<string> {
    const run = await this.#stellar.simulate(this.#ofSafe("address", safe));
    if (!run.value) throw new Error(`the registry failed: ${run.failure?.detail}`);
    return address.decode(run.value);
  }

  open(safe: Uint8Array): Promise<Receipt> {
    return this.#stellar.send(this.#ofSafe("open", safe));
  }

  async isOpen(account: string): Promise<boolean> {
    const key = new xdr.LedgerKeyContractData({
      contract: Address.fromString(account).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent,
    });
    return (await this.#stellar.entries([xdr.LedgerKey.contractData(key)])).length > 0;
  }

  #ofSafe(method: string, safe: Uint8Array): Invocation {
    return { contract: this.registry, method, args: [codec.bytesN(20).encode(safe)] };
  }

  /** Prepares a call that needs the approval of `account`, and asks it what the owners must sign. */
  async propose(safe: Uint8Array, account: string, invocation: Invocation, named: Asset[] = []): Promise<Proposal> {
    const run = await this.#stellar.simulate(invocation);
    if (run.failure) throw wouldFail(invocation, run.failure);
    const entry = run.auth.find((entry) => addressOf(entry)?.account === account);
    if (!entry) throw new Error("This call does not need the account's approval.");
    const expires = (await this.#stellar.now()).sequence + LIFETIME;
    return this.#describe(safe, account, invocation, entry, expires, named);
  }

  /**
   * The same proposal on another owner's computer, from `Proposal.entry`. Nothing that came along
   * is believed: the account says again what the owners sign.
   */
  async restore(safe: Uint8Array, entry: xdr.SorobanAuthorizationEntry): Promise<Proposal> {
    const account = await this.address(safe);
    const approval = addressOf(entry);
    const { function: fn, subInvocations } = entry.rootInvocation;
    if (approval?.account !== account) throw new Refusal("OtherAccount");
    if (fn.type !== "sorobanAuthorizedFunctionTypeContractFn" || subInvocations.length > 0) throw new Refusal("NotAPayment");
    const { sequence } = await this.#stellar.now();
    if (approval.expires <= sequence) throw new Refusal("TooLateToSign");
    if (approval.expires > sequence + LIFETIME + LAG) throw new Refusal("GoodForTooLong");
    const { contractAddress, functionName, args } = fn.contractFn;
    const contract = Address.fromScAddress(contractAddress).toString();
    const invocation = { contract, method: functionName.toString(), args };
    return this.#describe(safe, account, invocation, entry, approval.expires, []);
  }

  async #describe(
    safe: Uint8Array,
    account: string,
    invocation: Invocation,
    entry: xdr.SorobanAuthorizationEntry,
    expires: number,
    named: Asset[],
  ): Promise<Proposal> {
    // The SDK computes the payload; the signature it writes here is replaced in `approve`.
    let payload = new Uint8Array();
    const nobody = async (_: xdr.HashIdPreimage, bytes: Uint8Array) => {
      payload = Uint8Array.from(bytes);
      return { signatureScVal: xdr.ScVal.scvVoid() };
    };
    const draft = await authorizeEntry(entry, nobody, expires, this.#stellar.passphrase);
    const asked = await this.request(account, payload, contextsOf(entry.rootInvocation), named);
    const chainId = Number(await this.#chainId());
    const typedData = approvalData(chainId, account, asked, payload);
    // The contract wrote the text and computed the hash. Both must fit, or a wallet would show
    // something else than what the contract checks.
    if (!equal(hashTypedData(typedData), asked.hash)) throw new Error("the account computes another hash");
    const wrapped = safeMessageData(chainId, safe, asked.hash);
    return {
      account,
      safe,
      invocation,
      entry: draft,
      payload,
      expires,
      assets: named,
      request: asked,
      typedData,
      safeMessage: hashTypedData(wrapped),
      safeMessageData: wrapped,
    };
  }

  /** The account's own description of calls. */
  async request(account: string, payload: Uint8Array, contexts: xdr.ScVal, named: Asset[]): Promise<Request> {
    const args = [codec.bytesN(32).encode(payload), contexts, assets.encode(named)];
    const run = await this.#stellar.simulate({ contract: account, method: "request", args });
    if (!run.value) throw new Error(`The account cannot describe this call: ${run.failure?.name}`);
    return request.decode(run.value);
  }

  async #chainId(): Promise<bigint> {
    const run = await this.#stellar.simulate({
      contract: this.porthole.addresses.porthole,
      method: "chain_id",
      args: [],
    });
    return codec.u64.decode(run.value ?? xdr.ScVal.scvVoid());
  }

  /** The question that the account will ask the Safe. */
  question({ safe, request }: Proposal, signatures: Signature[]): Call {
    return {
      from: new Uint8Array(20),
      to: safe,
      data: isValidSignature(request.hash, joinSignatures(signatures)),
      gas: DEFAULT_GAS,
    };
  }

  /** The proposal's call with the owners' signatures and everything the account must see. */
  async sign(proposal: Proposal, signatures: Signature[], evidence: Evidence): Promise<xdr.SorobanAuthorizationEntry> {
    const value = approval.encode({
      ...evidence,
      signatures: joinSignatures(signatures),
      assets: proposal.assets,
    });
    const signer = async () => ({ signatureScVal: value });
    return authorizeEntry(proposal.entry, signer, proposal.expires, this.#stellar.passphrase);
  }

  /**
   * Tries the call with these signatures. The run says whether the account would accept them; if
   * so, `entry` is what `Stellar.send` takes. `signers` is how many of the 512 validators signed
   * the block.
   */
  async approve(proposal: Proposal, signatures: Signature[]): Promise<Approved & { signers: number }> {
    const { evidence, growing, signers } = await this.porthole.gather(this.question(proposal, signatures));
    return { ...(await this.approveWith(proposal, signatures, evidence, growing)), signers };
  }

  async approveWith(
    proposal: Proposal,
    signatures: Signature[],
    evidence: Evidence,
    growing: GrowingProof = nothingMore,
  ): Promise<Approved> {
    let entry = proposal.entry;
    const run = await complete(evidence, growing, async () => {
      entry = await this.sign(proposal, signatures, evidence);
      return this.#stellar.simulate(proposal.invocation, [entry]);
    });
    return { run, entry, evidence };
  }

  send(proposal: Proposal, entry: xdr.SorobanAuthorizationEntry): Promise<Receipt> {
    return this.#stellar.send(proposal.invocation, [entry]);
  }
}

export interface Approved {
  run: Run;
  entry: xdr.SorobanAuthorizationEntry;
  evidence: Evidence;
}

const nothingMore: GrowingProof = {
  proof: () => ({ nodes: [], codes: [], storedCodes: [] }),
  addMissing: () => Promise.reject(new Error("the proof is incomplete")),
};

/** A payment in any Stellar asset. */
export function transfer(token: string, from: string, to: string, amount: bigint): Invocation {
  if (amount > MOST) throw new Refusal("AmountTooLarge");
  const parts = new xdr.Int128Parts({ hi: amount >> 64n, lo: amount & ((1n << 64n) - 1n) });
  return {
    contract: token,
    method: "transfer",
    args: [address.encode(from), address.encode(to), xdr.ScVal.scvI128(parts)],
  };
}

/** The payment that a call makes, or null if it does something else. */
export function readTransfer({ contract, method, args }: Invocation): Transfer | null {
  const [from, to, amount] = args;
  if (method !== "transfer" || args.length !== 3 || !from || !to || amount?.type !== "scvI128") return null;
  const { hi, lo } = amount.i128;
  return { token: contract, from: address.decode(from), to: address.decode(to), amount: (hi << 64n) | lo };
}

export interface Transfer {
  token: string;
  from: string;
  to: string;
  amount: bigint;
}

/** The refusal of a call that was only tried. The number of an error means what the contract says it means. */
function wouldFail(invocation: Invocation, { name, code, contract, detail }: Failure): Refusal {
  const byToken = invocation.method === "transfer" && contract === invocation.contract && code !== null;
  return new Refusal(byToken ? (assetErrors[code] ?? `Error ${code}`) : name, detail);
}

/** Whose approval an entry is, and the first ledger in which it is worth nothing. */
function addressOf({ credentials }: xdr.SorobanAuthorizationEntry): { account: string; expires: number } | null {
  const read = ({ address, signatureExpirationLedger }: xdr.SorobanAddressCredentials) => ({
    account: Address.fromScAddress(address).toString(),
    expires: signatureExpirationLedger,
  });
  switch (credentials.type) {
    case "sorobanCredentialsAddress":
      return read(credentials.address);
    case "sorobanCredentialsAddressV2":
      return read(credentials.addressV2);
    default:
      return null;
  }
}

/** The calls of an authorization in the order in which Stellar shows them to the account. */
export function contextsOf(root: xdr.SorobanAuthorizedInvocation): xdr.ScVal {
  const contexts: xdr.ScVal[] = [];
  const visit = ({ function: fn, subInvocations }: xdr.SorobanAuthorizedInvocation) => {
    if (fn.type !== "sorobanAuthorizedFunctionTypeContractFn") throw new Error("the account only calls contracts");
    const { contractAddress, functionName, args } = fn.contractFn;
    const field = (name: string, val: xdr.ScVal) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(name), val });
    contexts.push(
      xdr.ScVal.scvVec([
        xdr.ScVal.scvSymbol("Contract"),
        xdr.ScVal.scvMap([
          field("args", xdr.ScVal.scvVec(args)),
          field("contract", xdr.ScVal.scvAddress(contractAddress)),
          field("fn_name", xdr.ScVal.scvSymbol(functionName)),
        ]),
      ]),
    );
    subInvocations.forEach(visit);
  };
  visit(root);
  return xdr.ScVal.scvVec(contexts);
}

/** The text that the owners approve, as EIP-712 data. See `contracts/safe-account/src/message.rs`. */
export function approvalData(
  chainId: number,
  account: string,
  { network, actions }: Pick<Request, "network" | "actions">,
  payload: Uint8Array,
): TypedData {
  return {
    domain: { name: "Porthole", version: "1", chainId },
    types: {
      EIP712Domain: [
        { name: "name", type: "string" },
        { name: "version", type: "string" },
        { name: "chainId", type: "uint256" },
      ],
      StellarApproval: [
        { name: "network", type: "string" },
        { name: "account", type: "string" },
        { name: "actions", type: "string[]" },
        { name: "payload", type: "bytes32" },
      ],
    },
    primaryType: "StellarApproval",
    message: { network, account, actions, payload: toHex(payload) },
  };
}

/** A Safe's owners never sign a message itself, but this wrapping of it, which names the Safe. */
export function safeMessageData(chainId: number, safe: Uint8Array, message: Uint8Array): TypedData {
  return {
    domain: { chainId, verifyingContract: toHex(safe) },
    types: {
      EIP712Domain: [
        { name: "chainId", type: "uint256" },
        { name: "verifyingContract", type: "address" },
      ],
      SafeMessage: [{ name: "message", type: "bytes" }],
    },
    primaryType: "SafeMessage",
    message: { message: toHex(message) },
  };
}

/** EIP-712, for the types that occur here. */
export function hashTypedData({ domain, types, primaryType, message }: TypedData): Uint8Array {
  const struct = (name: string, value: Record<string, unknown>): Uint8Array => {
    const fields = types[name]!;
    const type = `${name}(${fields.map((field) => `${field.type} ${field.name}`).join(",")})`;
    return keccak_256(concat([keccakText(type), ...fields.map((field) => encodeField(field.type, value[field.name]))]));
  };
  return keccak_256(concat([Uint8Array.of(0x19, 0x01), struct("EIP712Domain", domain), struct(primaryType, message)]));
}

function encodeField(type: string, value: unknown): Uint8Array {
  if (type === "string") return keccakText(value as string);
  if (type === "bytes") return keccak_256(fromHex(value as string));
  if (type === "bytes32") return fromHex(value as string);
  if (type === "address") return concat([new Uint8Array(12), fromHex(value as string)]);
  if (type === "uint256") return word(BigInt(value as number));
  if (type === "string[]") return keccak_256(concat((value as string[]).map(keccakText)));
  throw new Error(`no EIP-712 encoding for ${type}`);
}

const word = (value: bigint): Uint8Array => fromHex(value.toString(16).padStart(64, "0"));

/** Signs like a wallet: `r || s || v`. */
export function signWithKey(privateKey: Uint8Array, digest: Uint8Array): Signature {
  const signed = secp256k1.sign(digest, privateKey, { prehash: false, format: "recovered" });
  const bytes = concat([signed.slice(1), Uint8Array.of(27 + signed[0]!)]);
  return { owner: ethereumAddress(privateKey), bytes };
}

const ownerOf = (publicKey: Uint8Array): Uint8Array => keccak_256(publicKey.slice(1)).slice(12);

export const ethereumAddress = (privateKey: Uint8Array): Uint8Array =>
  ownerOf(secp256k1.getPublicKey(privateKey, false));

/** Finds out who made a signature. A wallet or an owner somewhere else gives only its 65 bytes. */
export function readSignature(digest: Uint8Array, bytes: Uint8Array): Signature {
  if (bytes.length !== 65) throw new Error("A signature has 65 bytes");
  const recovery = (bytes[64]! + 256 - 27) % 256;
  if (recovery > 1) throw new Error("This is not the signature of a wallet");
  const recovered = secp256k1.recoverPublicKey(concat([Uint8Array.of(recovery), bytes.slice(0, 64)]), digest, {
    prehash: false,
  });
  const publicKey = secp256k1.Point.fromBytes(recovered).toBytes(false);
  return { owner: ownerOf(publicKey), bytes };
}

/** The Safe wants the signatures in the order of the owners' addresses. */
export function joinSignatures(signatures: Signature[]): Uint8Array {
  const sorted = signatures.toSorted((a, b) => (toHex(a.owner) < toHex(b.owner) ? -1 : 1));
  return concat(sorted.map((signature) => signature.bytes));
}

/** `isValidSignature(bytes32,bytes)`. */
export function isValidSignature(message: Uint8Array, signatures: Uint8Array): Uint8Array {
  return concat([
    fromHex("0x1626ba7e"),
    message,
    word(0x40n),
    word(BigInt(signatures.length)),
    signatures,
    new Uint8Array(-signatures.length & 31),
  ]);
}

/** The id Stellar gives a network. */
export const networkId = (passphrase: string): Uint8Array => hash(text.encode(passphrase));
