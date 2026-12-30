/**
 * Asks through the connector as Claude Code does, on the live networks, and compares its answers with
 * those of an Ethereum server. Then falsifies every proof.
 *
 *     npm run connector
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, eras } from "../packages/mcp/test/client.ts";
import { decodeResult, formatValue } from "../packages/kit/src/abi.ts";
import { networks } from "../packages/kit/src/networks.ts";
import { demoSafe, payees, questionCall, questions, type PlainQuestion } from "../packages/kit/src/questions.ts";
import { LiveEthereum } from "../packages/kit/src/source.ts";
import { lies } from "../packages/kit/src/tamper.ts";

const project = await mkdtemp(join(tmpdir(), "porthole-connector-"));
const asked: PlainQuestion[] = [
  ...questions.map(({ network, contract, function: text, args }) => ({ network, contract, function: text, args })),
  { network: "sepolia", contract: demoSafe.address, function: "getOwners()(address[])", args: [] },
];
let mistakes = 0;
const say = (isRight: boolean, text: string) => {
  if (!isRight) mistakes++;
  console.log(`${isRight ? "ok   " : "WRONG"} ${text}`);
};

async function compare(porthole: Awaited<ReturnType<typeof connect>>, question: PlainQuestion): Promise<void> {
  const { data, text, isError } = await porthole.call("ask_ethereum", { ...question });
  if (isError) return say(false, `${question.function}: ${text}`);
  const { fn, call } = questionCall(question);
  const server = await new LiveEthereum(networks[question.network]).serverAnswer(call, BigInt(data.block));
  const expected = server && decodeResult(fn, server.data).map(formatValue).join();
  say(data.values.join() === expected, `${question.function} at block ${data.block}, like an Ethereum server`);
  const checked = await porthole.call("check_proof", { file: data.proof_file, falsify: "all" });
  const names: (string | null)[] = checked.data?.falsified.map(({ refused_as }: { refused_as: string | null }) => refused_as) ?? [];
  const isRefused = names.length === lies.length && names.every((name, index) => name && lies[index]!.refusals.includes(name));
  say(isRefused, `${question.function}, with seven lies: ${names.join(", ") || checked.text}`);
}

try {
  for (const era of eras) {
    const porthole = await connect(era, project);
    console.log(`\nThe protocol ${era === "legacy" ? "before" : "since"} July 2026`);
    await Promise.all(asked.map((question) => compare(porthole, question)));
    const safe = { safe: demoSafe.address, network: "sepolia" };
    const account = await porthole.call("safe_account", safe);
    say(account.data?.threshold === 2 && account.data.owners.length === 3, `the demo's Safe: ${account.data?.account ?? account.text}`);
    const payment = await porthole.call("prepare_safe_payment", { ...safe, to: payees[0]!.address, amount: "25" });
    say(payment.data?.actions.join() === `Send 25 XLM to ${payees[0]!.address}`, `a payment: ${payment.data?.actions ?? payment.text}`);
    await porthole.client.close();
  }
} finally {
  await rm(project, { recursive: true, force: true });
}
if (mistakes > 0) process.exitCode = 1;
console.log(mistakes === 0 ? "\nEverything is as it should be." : `\n${mistakes} mistakes.`);
