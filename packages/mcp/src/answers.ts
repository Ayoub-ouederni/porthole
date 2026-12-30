/** Asks Ethereum contracts, and checks answers that were kept. */
import { encodeCall, formatValue, revertReason } from "../../kit/src/abi.ts";
import { toHex } from "../../kit/src/bytes.ts";
import { Refusal } from "../../kit/src/errors.ts";
import { formatAmount } from "../../kit/src/format.ts";
import { answerText, compareValidators, recheck, tamper, type Proven, type Validators } from "../../kit/src/proof-file.ts";
import type { PlainQuestion } from "../../kit/src/questions.ts";
import { lies } from "../../kit/src/tamper.ts";
import type { Context } from "./context.ts";
import { result, short, shortAll, type Result } from "./result.ts";

/** Which value of an answer is an amount, and how many of its digits stand behind the point. */
export interface Amount {
  decimals: number;
  position: number;
}

export async function ask(context: Context, question: PlainQuestion, amount?: Amount): Promise<Result> {
  const proven = await context.prove(question);
  const readable = amount && readAmount(proven, amount);
  const [validators, path] = await Promise.all([compareValidators(proven), context.save(proven)]);
  const { recordedAt, deployments } = context.demo;
  const { porthole } = deployments.chains[question.network];
  return result(
    [
      `Answer: ${short(answerText(proven.answer, proven.values))}`,
      readable && `As an amount: ${readable}`,
      stateOf(proven),
      path && `Proof: ${path}`,
    ],
    [
      `Porthole's contract ${porthole} answered on Stellar's ${deployments.network}. The same contract gave the same answer again on this computer.`,
      about(validators),
      !fits(proven) && "The contract returned more than these types take up. Check the return types: the values may mean something else.",
      path ? "check_proof checks the file again, without trusting this answer." : "The proof could not be saved in this folder.",
      context.recorded,
    ],
    {
      ...facts(proven, validators),
      ...(readable ? { amount: readable } : {}),
      porthole,
      proof_file: path,
      recorded_at: recordedAt?.toISOString() ?? null,
    },
  );
}

/** Checks a file again. `lie` is one of the seven that `tamper.ts` knows, or "all". */
export async function check(context: Context, path: string, lie?: string): Promise<Result> {
  const file = await context.load(path);
  const { engine, demo } = context;
  const proven = await recheck(file, engine, demo.deployments);
  const validators = await compareValidators(file);
  const { network, contract, function: text, args } = file.question;
  const question = `${text} of ${contract} on ${network}${args.length > 0 ? ` with ${args.join(", ")}` : ""}`;
  const told = lies.filter(({ id }) => lie === "all" || lie === id);
  const reactions = [];
  for (const one of told) {
    const { refusal } = await tamper(file, one, engine, demo.deployments);
    reactions.push({ lie: one.id, what: one.title, refused_as: refusal?.name ?? null, reason: refusal?.message ?? null });
  }
  return result(
    [
      validators === "confirmed"
        ? "The proof holds: Porthole's contract, run on this computer, gives the answer in the file."
        : "Porthole's contract, run on this computer, gives the answer in the file. Who signed is not known yet, see below.",
      `Question: ${short(question)}`,
      `Answer: ${short(answerText(proven.answer, proven.values))}`,
      stateOf(proven),
      ...reactions.map(({ what, refused_as, reason }) =>
        refused_as ? `- ${what}: refused as ${refused_as}. ${reason}` : `- ${what}: no effect, the answer stays the true one.`,
      ),
    ],
    [
      about(validators),
      validators !== "confirmed" && "Somebody could have invented validators and signed for them. Before you rely on this file, check it again with a connection to the internet.",
      told.length > 0 && "The evidence was falsified in memory. The file is unchanged.",
    ],
    { ...facts(proven, validators), holds: validators === "confirmed", question, falsified: reactions },
  );
}

function stateOf({ question, answer, signers }: Proven): string {
  const chain = question.network === "mainnet" ? "Ethereum" : "Sepolia, Ethereum's test network";
  return `State of ${chain} at block ${answer.block}, ${timeOf(answer.timestamp)}, which ${signers} of 512 validators signed.`;
}

/** Whether the return types explain everything that came back. A wrong type can still give a number. */
const fits = ({ fn, answer, values }: Proven): boolean =>
  answer.outcome !== "Returned" ||
  fn.outputs.length === 0 ||
  encodeCall({ ...fn, inputs: fn.outputs }, values).length - fn.selector.length === answer.data.length;

/** What remains to be believed. */
const about = (validators: Validators): string =>
  validators === "confirmed"
    ? "Ethereum's servers name the same validators as Porthole."
    : "Whether these are Ethereum's validators was not compared: no server could be reached.";

function facts({ question, fn, answer, values, signers }: Proven, validators: Validators): Record<string, unknown> {
  return {
    network: question.network,
    contract: question.contract,
    outcome: { Returned: "returned", Reverted: "reverted", Halted: "broke off" }[answer.outcome],
    values: shortAll(values.map(formatValue)),
    // Bytes that nobody gave a type.
    ...(answer.outcome === "Returned" && fn.outputs.length === 0 ? { data: short(toHex(answer.data)) } : {}),
    ...(answer.outcome === "Reverted" ? { reason: short(revertReason(answer.data) ?? toHex(answer.data)) } : {}),
    block: Number(answer.block),
    block_time: timeOf(answer.timestamp),
    signers,
    validators,
  };
}

export const timeOf = (seconds: bigint): string => new Date(Number(seconds) * 1000).toISOString().replace(".000", "");

function readAmount({ answer, values }: Proven, { decimals, position }: Amount): string | undefined {
  if (answer.outcome !== "Returned") return undefined;
  const value = values[position];
  if (typeof value !== "bigint") throw new Refusal("BadQuestion", `Value ${position} of the answer is not a number, so it is no amount.`);
  return formatAmount(value, decimals);
}
