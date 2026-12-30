/** Every way in which the contracts and this kit refuse, with the reason in one sentence. */
import type { Failure, Run } from "./stellar.ts";
import { ethereumErrors, portholeErrors } from "./types.ts";

export const accountErrors = {
  201: "NotApproved",
  202: "UnsupportedAction",
  203: "UnreadableAction",
  204: "NoRecovery",
  205: "SilenceTooShort",
} as const;

export const contractErrors: Record<number, string> = { ...ethereumErrors, ...portholeErrors, ...accountErrors };

/** What the contract of a classic Stellar asset says. Its numbers are also those of the light client's errors. */
export const assetErrors: Record<number, string> = {
  6: "PayeeDoesNotExist",
  8: "NegativeAmount",
  10: "NotEnoughMoney",
  11: "Deauthorized",
  12: "AmountTooLarge",
  13: "PayeeDoesNotTakeAsset",
  14: "TooLittleForNewAccount",
};

export const explanations: Record<string, string> = {
  InvalidConfig: "The light client was deployed with settings that make no sense.",
  ClientExpired: "The light client has not heard from Ethereum for too long and stopped for good.",
  SlotsOutOfOrder: "The dates in the update contradict each other.",
  WrongFork: "The update names the wrong version of Ethereum's rules.",
  UnknownCommittee: "The contract does not know the validators who are said to have signed.",
  NotEnoughSigners: "Fewer than two thirds of the 512 validators signed.",
  BadSignature: "The validators did not sign this.",
  BadAbsentKey: "A key is not that of the validator who is said to be absent.",
  BadFinalityProof: "The signed block does not call this block final.",
  BadCommitteeProof: "The signed block names other validators for the next period.",
  BadExecutionProof: "The execution block is not the one in the final beacon block.",
  CommitteeNotFinal: "The next validators are not final yet.",
  UnknownRules: "The block follows rules of Ethereum that this version does not know.",
  UnknownBlock: "The light client has not kept this block.",
  StateTooOld: "Ethereum's state is older than the caller accepts.",
  WrongStateRoot: "The proof is about another block.",
  AccountNotProven: "The proof of an account is incomplete or was changed.",
  StorageNotProven: "The proof of a stored value is incomplete or was changed.",
  CodeNotProven: "The code of a contract is missing or was changed.",
  MalformedNode: "A piece of the proof has the right hash but no meaning.",
  CodeNotStored: "The proof relies on a saved code that is not there.",
  UnsupportedInstruction: "The code asks for something that cannot be proven here.",
  UnsupportedPrecompile: "The code uses a built-in function of Ethereum that is not supported.",
  TooMuchMemory: "The code needs more memory than Stellar allows.",
  NotApproved: "The Safe's own code does not accept the signatures for this action.",
  UnsupportedAction: "The account only calls contracts.",
  UnreadableAction: "An argument of the call cannot be shown to the owners.",
  NoRecovery: "There is no recovery address, or the silence has not lasted long enough.",
  AlreadyUsed: "This approval was used before, and Stellar remembers.",
  SilenceTooShort: "A recovery needs at least thirty days of silence.",
  PayeeDoesNotExist: "There is no account at the payee's address yet.",
  NegativeAmount: "An amount cannot be negative.",
  NotEnoughMoney: "The account does not have this much, or would keep less than Stellar asks it to.",
  Deauthorized: "The issuer does not let this account use the asset.",
  AmountTooLarge: "The payee cannot hold this much.",
  PayeeDoesNotTakeAsset: "The payee has not said that it accepts this asset.",
  TooLittleForNewAccount: "There is no account at the payee's address yet, and opening one takes at least 1 XLM.",
  AccountNotOpen: "The Safe's account on Stellar is not open yet. Opening it takes a transaction, which anybody can send.",
  NoSafe: "There is no Safe at this address on this network.",
  OtherAccount: "This payment is not from the account of this Safe.",
  NotAPayment: "This is not a payment in XLM.",
  TooLateToSign: "An approval is good for one hour, and this one is older. Prepare the payment again.",
  GoodForTooLong: "An approval is good for one hour, but this one would be good for longer. Do not sign it.",
  BrokenLink: "A part of this link is missing or was changed.",
  ServersBehind: "Ethereum's servers are behind the light client on Stellar. Ask again in a minute.",
  AnswersDiffer: "The contract's code gives another answer here than the Stellar server said.",
  AnswerChanged: "The proof leads to another answer than the one in the file.",
  OtherContracts: "The Stellar contracts are not those of this repository, or were set up differently.",
  OtherValidators: "The light client trusts other validators than Ethereum's servers name.",
  UnreadableProof: "This is not a proof that Porthole wrote, or a part of it is missing.",
  NobodyAnswers: "There is no contract at this address, or it does not know this function.",
  OtherReturnType: "The contract answered, but not with the types that were asked for.",
  LightClientBehind: "Nobody has told the light client on Stellar about Ethereum for days. That takes transactions first.",
};

/** A refusal where an answer was expected. Its `name` says why, the message explains it. */
export class Refusal extends Error {
  constructor(name: string, detail = name) {
    super(explanations[name] ?? detail);
    this.name = name;
  }

  static of({ failure }: { failure: Failure | null } | Run): Refusal {
    return failure ? new Refusal(failure.name, failure.detail) : new Refusal("NoAnswer", "The contract returned nothing.");
  }
}
