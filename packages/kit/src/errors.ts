/** Every way in which the contracts refuse, with the reason in one sentence. */
import { ethereumErrors, portholeErrors } from "./types.ts";

export const accountErrors = {
  201: "NotApproved",
  202: "UnsupportedAction",
  203: "UnreadableAction",
  204: "NoRecovery",
  205: "SilenceTooShort",
} as const;

export const contractErrors: Record<number, string> = { ...ethereumErrors, ...portholeErrors, ...accountErrors };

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
};
