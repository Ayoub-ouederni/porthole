/** The Stellar account of a Safe on Ethereum, and payments that its owners can sign. */
import { StrKey } from "@stellar/stellar-sdk";
import { formatAddress } from "../../kit/src/abi.ts";
import { toHex } from "../../kit/src/bytes.ts";
import { Refusal } from "../../kit/src/errors.ts";
import { formatAmount, parseAmount } from "../../kit/src/format.ts";
import { writeLink } from "../../kit/src/payment-link.ts";
import { questionCall } from "../../kit/src/questions.ts";
import { transfer } from "../../kit/src/safe.ts";
import { timeOf } from "./answers.ts";
import { repository, type Context, type NetworkName } from "./context.ts";
import { result, type Result } from "./result.ts";

const XLM_DECIMALS = 7;
/** Stellar closes a ledger about every five seconds. */
const LEDGER_SECONDS = 5n;

export interface SafeName {
  network: NetworkName;
  /** An address on Ethereum. */
  safe: string;
}

interface Safe {
  network: NetworkName;
  /** 20 bytes. */
  safe: Uint8Array;
  owners: string[];
  threshold: number;
  block: bigint;
  proofs: (string | null)[];
  account: string;
  isOpen: boolean;
}

/** Owners and threshold are proven like every other answer. */
async function read(context: Context, { network, safe }: SafeName): Promise<Safe> {
  const ask = async (text: string) => {
    const proven = await context.prove({ network, contract: safe, function: text, args: [] }).catch((error: unknown) => {
      const isOther = error instanceof Refusal && ["NobodyAnswers", "OtherReturnType"].includes(error.name);
      throw isOther ? new Refusal("NoSafe") : error;
    });
    if (proven.answer.outcome !== "Returned") throw new Refusal("NoSafe");
    return { value: proven.values[0]!, block: proven.answer.block, path: await context.save(proven) };
  };
  // Throws if the address is wrong, before anything is asked.
  const { call } = questionCall({ network, contract: safe, function: "getOwners()", args: [] });
  const accounts = context.accounts(network);
  const [owners, threshold, account] = await Promise.all([
    ask("getOwners()(address[])"),
    ask("getThreshold()(uint256)"),
    accounts.address(call.to),
  ]);
  return {
    network,
    safe: call.to,
    owners: (owners.value as Uint8Array[]).map(formatAddress),
    threshold: Number(threshold.value),
    block: owners.block < threshold.block ? owners.block : threshold.block,
    proofs: [owners.path, threshold.path],
    account,
    isOpen: await accounts.isOpen(account),
  };
}

const howToOpen = ({ page }: Context): string | false =>
  page.startsWith("http://localhost") && `The page runs on this computer while \`npm start\` runs in ${repository}. Start it before the user opens the link.`;

const about = ({ owners, threshold, block, network }: Safe): string[] => [
  `Owners, proven at block ${block} of ${network}: ${owners.join(", ")}`,
  `Signatures needed: ${threshold} of ${owners.length}`,
];

export async function safeAccount(context: Context, name: SafeName): Promise<Result> {
  const safe = await read(context, name);
  const { account, isOpen, owners, threshold, block, proofs } = safe;
  const balance = isOpen ? formatAmount(await context.demo.balance(account), XLM_DECIMALS) : null;
  const page = `${context.page}#${writeLink(safe)}`;
  return result(
    [
      `Account on Stellar's test network: ${account}`,
      ...about(safe),
      isOpen && `The account is open and has ${balance} XLM.`,
      `Page of this Safe: ${page}`,
    ],
    [
      context.recorded,
      !isOpen && "The account is not open yet. It can be paid already. Before it can pay, somebody has to open it, which the page does.",
      howToOpen(context),
    ],
    { ...name, account, owners, threshold, block: Number(block), is_open: isOpen, balance_xlm: balance, proof_files: proofs, page },
  );
}

/** Prepares what the owners sign. This connector has no key: it neither signs nor sends. */
export async function preparePayment(context: Context, name: SafeName, to: string, amount: string): Promise<Result> {
  if (!StrKey.isValidEd25519PublicKey(to) && !StrKey.isValidContract(to)) {
    throw new Refusal("BadPayment", `"${to}" is not an address on Stellar. Those start with G or C and have 56 letters and digits.`);
  }
  const stroops = parse(amount);
  const safe = await read(context, name);
  if (!safe.isOpen) throw new Refusal("AccountNotOpen");
  const accounts = context.accounts(name.network);
  const payment = transfer(context.demo.xlm, safe.account, to, stroops);
  const { entry, request, expires, safeMessage, safeMessageData, typedData } = await accounts.propose(safe.safe, safe.account, payment);
  const now = await context.demo.stellar.now();
  const until = timeOf(now.timestamp + BigInt(expires - now.sequence) * LEDGER_SECONDS);
  const page = `${context.page}#${writeLink({ ...safe, payment: { entry, signatures: [] } })}`;
  return result(
    [
      `What the owners approve, in the words of the account's own contract: ${request.actions.join("; ")}`,
      `From: ${safe.account} on Stellar's test network`,
      ...about(safe),
      `Page: ${page}`,
      `Each wallet shows a SafeMessage with the hash ${toHex(request.hash)}. The hash that is signed is ${toHex(safeMessage)}`,
      `For a wallet elsewhere, eth_signTypedData_v4 takes: ${JSON.stringify(safeMessageData)}`,
    ],
    [
      context.recorded && `${context.recorded} So this payment is only an example. It cannot be sent.`,
      "Prepared, not signed and not sent. This connector has no key and cannot do either.",
      "The owners open the page, sign with their wallets and send the payment. The page also gives a link for the next owner, with the signatures so far.",
      howToOpen(context),
      `The approval is good until about ${until}. After that, prepare the payment again.`,
    ],
    {
      ...name,
      account: safe.account,
      to,
      amount_xlm: formatAmount(stroops, XLM_DECIMALS),
      actions: request.actions,
      owners: safe.owners,
      threshold: safe.threshold,
      good_until: until,
      message_hash: toHex(request.hash),
      signed_hash: toHex(safeMessage),
      approval: typedData,
      safe_message: safeMessageData,
      proof_files: safe.proofs,
      page,
    },
  );
}

function parse(amount: string): bigint {
  try {
    const stroops = parseAmount(amount, XLM_DECIMALS);
    if (stroops > 0n) return stroops;
  } catch {
    // Said below.
  }
  throw new Refusal("BadPayment", `"${amount}" is not an amount of XLM. Write it like 25 or 0.5, with at most 7 decimals.`);
}
