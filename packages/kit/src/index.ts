/** What the npm package `stellar-porthole` offers. The short ways first, then what they are made of. */
import type { xdr } from "@stellar/stellar-sdk";
import type { Engine } from "./engine.ts";
import { deployments, loadEngine } from "./files.ts";
import { networks, type Network } from "./networks.ts";
import { Porthole, type Evidence } from "./porthole.ts";
import { prove, recheck, type ProofFile, type Proven } from "./proof-file.ts";
import type { PlainQuestion } from "./questions.ts";
import { SafeAccounts } from "./safe.ts";
import * as codec from "./scval.ts";
import { LiveEthereum } from "./source.ts";
import { LiveStellar, type Stellar } from "./stellar.ts";

let engine: Promise<Engine> | undefined;

/** Porthole for one of the Ethereum networks. With a `payer`, `stellar` can also send. */
export const openPorthole = (network: Network["name"], stellar: Stellar = new LiveStellar(deployments)): Porthole =>
  new Porthole(stellar, new LiveEthereum(networks[network]), deployments.chains[network]);

/** The Stellar accounts of the Safes on one of the Ethereum networks. */
export const openSafeAccounts = (network: Network["name"], stellar?: Stellar): SafeAccounts =>
  new SafeAccounts(openPorthole(network, stellar), deployments.chains[network].registry);

/**
 * Asks a contract on Ethereum. Porthole answers on Stellar and again on this computer. Throws a
 * `Refusal` if a check fails. The result can be kept with `writeProof`.
 */
export const ask = async (question: PlainQuestion, stellar?: Stellar): Promise<Proven> =>
  prove(openPorthole(question.network, stellar), await (engine ??= loadEngine()), deployments, question);

/**
 * Lets the contracts answer again from a proof alone. Throws a `Refusal` if something in it was
 * changed. Only `compareValidators` can say whether those who signed are Ethereum's validators.
 */
export const check = async (proof: ProofFile): Promise<Proven> => recheck(proof, await (engine ??= loadEngine()), deployments);

/** The arguments `updates`, `block` and `proof` of a contract that calls Porthole. */
export const proofArguments = ({ updates, block, proof }: Evidence): xdr.ScVal[] => [
  codec.vec(codec.update).encode(updates),
  codec.u64.encode(block),
  codec.proof.encode(proof),
];

export { deployments, loadEngine, networks, codec, LiveEthereum, LiveStellar, Porthole, SafeAccounts, prove, recheck };
export { decodeResult, encodeCall, formatAddress, formatValue, parseFunction, parseValue, readAddress, revertReason } from "./abi.ts";
export type { AbiFunction, AbiValue } from "./abi.ts";
export { fromHex, toHex } from "./bytes.ts";
export type { Deployments } from "./deployments.ts";
export { Engine } from "./engine.ts";
export { explanations, Refusal } from "./errors.ts";
export { formatAmount, parseAmount } from "./format.ts";
export type { Network } from "./networks.ts";
export { readLink, writeLink, type SafeLink, type SharedPayment } from "./payment-link.ts";
export type { Evidence, Reply } from "./porthole.ts";
export { answerText, compareValidators, readProof, tamper, writeProof, type ProofFile, type Proven, type Validators } from "./proof-file.ts";
export { questionCall, type PlainQuestion } from "./questions.ts";
export { RecordedStellar, type Snapshot } from "./recorded.ts";
export { readSignature, readTransfer, signWithKey, transfer, type Proposal, type Signature, type TypedData } from "./safe.ts";
export type { Failure, Invocation, Receipt, Run, Stellar } from "./stellar.ts";
export { lies, type Lie } from "./tamper.ts";
export type { Answer, Block, Call, Outcome, Proof, Update } from "./types.ts";
