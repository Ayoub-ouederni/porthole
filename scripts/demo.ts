/**
 * The demo in a terminal.
 *
 *     npm run demo                  asks Ethereum's and Stellar's networks
 *     npm run demo -- --recorded    needs no network
 */
import { readFile } from "node:fs/promises";
import { Keypair } from "@stellar/stellar-sdk";
import { Demo, Refusal } from "../packages/kit/src/demo.ts";
import { Engine } from "../packages/kit/src/engine.ts";
import { explanations } from "../packages/kit/src/errors.ts";
import { formatAmount } from "../packages/kit/src/format.ts";
import type { Json } from "../packages/kit/src/json.ts";
import { demoSafe, payees, questions } from "../packages/kit/src/questions.ts";
import type { Run } from "../packages/kit/src/stellar.ts";
import { lies } from "../packages/kit/src/tamper.ts";
import { readDeployments, root, XLM } from "./common.ts";

const recorded = process.argv.includes("--recorded");

const title = (text: string) => console.log(`\n\x1b[1m${text}\x1b[0m`);
const line = (label: string, text: string) => console.log(`  ${label.padEnd(42)} ${text}`);
const outcome = ({ failure }: Run) =>
  failure ? `refused: ${failure.name}. ${explanations[failure.name] ?? failure.detail}` : "accepted";

async function open(): Promise<Demo> {
  if (!recorded) return Demo.live(await readDeployments(), Keypair.random());
  const engine = await Engine.load(await readFile(new URL("wasm/stellar_host.wasm", root)));
  return Demo.recorded(engine, JSON.parse(await readFile(new URL("recordings/demo.json", root), "utf8")) as Json);
}

const demo = await open();
console.log(
  demo.recordedAt
    ? `Recorded on ${demo.recordedAt.toISOString()}. Stellar's contract host runs the contracts here.`
    : "Live, on Stellar's test network.",
);

title("1. Ask an Ethereum contract, on Stellar");
for (const question of questions) {
  const { values, answer, reply, server, agrees } = await demo.ask(question);
  const { index, decimals, unit } = question.display!;
  console.log(`\n  ${question.title}`);
  line("Stellar runs its code and says", `${formatAmount(values[index] as bigint, decimals)} ${unit}`);
  line("An Ethereum server says", agrees ? "the same, byte for byte" : server ? "SOMETHING ELSE" : "nothing, no server answered");
  const cost = `${(reply.run.instructions / 1e6).toFixed(1)} of 400 million instructions`;
  line("Proven by", `block ${answer.block}, signed by ${reply.signers} of 512 validators, ${cost}`);
}

title("2. Lie to it");
const question = questions[0]!;
const honest = await demo.wholeEvidence(question);
for (const lie of lies) {
  const { run, outcome: result } = await demo.tell(lie, question, honest);
  line(lie.title, result === "harmless" ? "no effect: the contract knows this block already" : outcome(run));
  if (result === "fooled") throw new Error("Porthole was fooled");
}

title("3. Pay on Stellar with a Safe on Ethereum");
const payee = payees[0]!;
const proposal = await demo.propose(payee.address, 25n * XLM);
const [ada, grace] = demoSafe.owners.map((owner) => demo.sign(proposal, owner.privateKey));
const mallory = demo.sign(proposal, demoSafe.stranger.privateKey);
line("The owners sign", proposal.request.actions[0]!);
line("Ada alone", outcome((await demo.accounts.approve(proposal, [ada!])).run));
line("Ada and Mallory, who is no owner", outcome((await demo.accounts.approve(proposal, [ada!, mallory])).run));
const approved = await demo.accounts.approve(proposal, [ada!, grace!]);
if (approved.run.failure) throw new Refusal(approved.run);
const receipt = await demo.accounts.send(proposal, approved.entry);
line("Ada and Grace", outcome(receipt));
if (receipt.transaction) {
  line("", `${demo.deployments.explorer}/tx/${receipt.transaction}`);
  line("", `for ${formatAmount(receipt.fee, 7)} XLM`);
}
line("The same approval again", outcome(await demo.accounts.send(proposal, approved.entry)));
