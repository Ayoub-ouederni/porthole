/**
 * Tries to cheat Porthole on Stellar's test network and writes what happened to `docs/ATTACKS.md`.
 *
 *     npm run attacks
 *
 * Every attack is really sent. A simulation would refuse it for free, so the transactions borrow
 * the price of an honest one; they are in the ledger as failed.
 *
 * A light client that already knows a block does not look at news about it, true or false. So the
 * lies about blocks wait for one that it has not seen, which can take a few minutes.
 */
import { writeFile } from "node:fs/promises";
import { Asset, Keypair, type xdr } from "@stellar/stellar-sdk";
import { decodeResult, encodeCall, parseFunction, parseValue } from "../packages/kit/src/abi.ts";
import { equal, fromHex } from "../packages/kit/src/bytes.ts";
import { explanations } from "../packages/kit/src/errors.ts";
import { networks } from "../packages/kit/src/networks.ts";
import { DEFAULT_GAS, DEFAULT_MAX_AGE, Porthole } from "../packages/kit/src/porthole.ts";
import { demoSafe, questions } from "../packages/kit/src/questions.ts";
import { SafeAccounts, signWithKey, transfer, type Signature } from "../packages/kit/src/safe.ts";
import * as codec from "../packages/kit/src/scval.ts";
import { LiveEthereum } from "../packages/kit/src/source.ts";
import type { Invocation, Receipt } from "../packages/kit/src/stellar.ts";
import { lies } from "../packages/kit/src/tamper.ts";
import { newStellar, pause, readDeployments, root, transactionLink, XLM } from "./common.ts";

const deployments = await readDeployments();

interface Row {
  attempt: string;
  expected: string[];
  receipt: Receipt;
  note?: string;
}

/** Lies about an ordinary question: how much USDC an address has. */
async function lieAboutEthereum(): Promise<Row[]> {
  const question = questions[0]!;
  const fn = parseFunction(question.function);
  const data = encodeCall(fn, question.args.map((arg, index) => parseValue(fn.inputs[index]!, arg)));
  const call = { from: new Uint8Array(20), to: fromHex(question.contract), data, gas: DEFAULT_GAS };
  const first = new Porthole(newStellar(), new LiveEthereum(networks.mainnet), deployments.chains.mainnet);
  while ((await first.source.updates(await first.clientState())).length === 0) await pause(20_000);
  const { evidence } = await first.gather(call, { whole: true });
  const honest = first.invocation(call, evidence);
  const { value } = await first.stellar.simulate(honest);
  if (!value) throw new Error("the honest call fails");
  const { data: truth, block } = codec.answer.decode(value);
  const server = await first.source.serverAnswer(call, block);
  if (!server || !equal(server.data, truth)) throw new Error("the honest answer is wrong");
  const [amount] = decodeResult(fn, truth);

  const price = await first.stellar.cost(honest);
  const attempts = lies.map((lie) => ({
    attempt: lie.title,
    expected: lie.refusals,
    invocation: first.invocation(call, lie.tell(evidence, truth)),
  }));
  attempts.push({
    attempt: "Ask for a state of the last minute",
    expected: ["StateTooOld"],
    invocation: first.invocation(call, evidence, 60n),
  });
  const refused = await Promise.all(
    attempts.map(async ({ attempt, expected, invocation }) => {
      return { attempt, expected, receipt: await newStellar().sendAnyway(price, invocation) };
    }),
  );
  const receipt = await first.stellar.send(honest);
  const note = `${Number(amount) / 1e6} USDC`;
  return [...refused, { attempt: "The truth, for comparison", expected: [], receipt, note }];
}

/** Lies to the Stellar account of a Safe. */
async function lieToTheSafe(): Promise<Row[]> {
  const stellar = newStellar();
  const porthole = new Porthole(stellar, new LiveEthereum(networks.sepolia), deployments.chains.sepolia);
  const accounts = new SafeAccounts(porthole, deployments.chains.sepolia.registry);
  const safe = fromHex(demoSafe.address);
  const account = await accounts.address(safe);
  const xlm = Asset.native().contractId(deployments.passphrase);
  const supplier = Keypair.random().publicKey();
  await stellar.fund(supplier);

  const payment = transfer(xlm, account, supplier, 25n * XLM);
  const proposal = await accounts.propose(safe, account, payment);
  const [ada, grace] = demoSafe.owners.map((owner) => signWithKey(fromHex(owner.privateKey), proposal.safeMessage));
  const mallory = signWithKey(fromHex(demoSafe.stranger.privateKey), proposal.safeMessage);

  // If nobody has updated the light client lately, an approval without an update is too old.
  const { timestamp } = await stellar.now();
  const latest = await porthole.latest();
  const old = timestamp - latest.timestamp > DEFAULT_MAX_AGE;

  const good = await accounts.approve(proposal, [ada!, grace!]);
  if (good.run.failure) throw new Error(`the honest payment fails: ${good.run.failure.detail}`);
  const price = await stellar.cost(payment, [good.entry]);
  const attack = async (attempt: string, expected: string[], call: Invocation, entry: xdr.SorobanAuthorizationEntry) => {
    return { attempt, expected, receipt: await newStellar().sendAnyway(price, call, [entry]) };
  };
  // With a complete proof for just these signatures, so that only the Safe can object.
  const signedBy = async (signatures: Signature[]) => (await accounts.approve(proposal, signatures)).entry;

  const more = transfer(xlm, account, supplier, 2_500n * XLM);
  const moreProposal = await accounts.propose(safe, account, more);
  const stolen = (await accounts.approve(moreProposal, [ada!, grace!])).entry;
  const stale = await accounts.sign(proposal, [ada!, grace!], { ...good.evidence, updates: [], block: 0n });
  const rows: Row[] = await Promise.all([
    ...(old ? [attack("Both owners, but Ethereum's state is older than 30 minutes", ["StateTooOld"], payment, stale)] : []),
    attack("One signature of two", ["NotApproved"], payment, await signedBy([ada!])),
    attack("The same owner twice", ["NotApproved"], payment, await signedBy([ada!, ada!])),
    attack("An owner and a stranger", ["NotApproved"], payment, await signedBy([ada!, mallory])),
    attack("The signatures for 25 XLM on a payment of 2,500", ["NotApproved"], more, stolen),
  ]);
  const honest = await accounts.send(proposal, good.entry);
  if (honest.failure) throw new Error(`the honest payment failed: ${honest.failure.detail}`);
  rows.push({ attempt: "Both owners, for comparison", expected: [], receipt: honest, note: proposal.request.actions[0]! });
  rows.push(await attack("The same approval again", ["AlreadyUsed"], payment, good.entry));

  // Another Safe with the same two owners.
  const other = fromHex("0x4857c69219bBF60ed20Ae990f4B1a0c7ca31E2cE");
  const otherAccount = await accounts.address(other);
  if (!(await accounts.isOpen(otherAccount))) {
    await accounts.open(other);
    await stellar.send(transfer(xlm, stellar.payer.publicKey(), otherAccount, 100n * XLM));
  }
  const theirs = transfer(xlm, otherAccount, supplier, 25n * XLM);
  const theirProposal = await accounts.propose(other, otherAccount, theirs);
  const theirOwn = demoSafe.owners.slice(0, 2).map((owner) => signWithKey(fromHex(owner.privateKey), theirProposal.safeMessage));
  const theirGood = await accounts.approve(theirProposal, theirOwn);
  if (theirGood.run.failure) throw new Error(`the other Safe cannot pay: ${theirGood.run.failure.detail}`);
  const theirPrice = await stellar.cost(theirs, [theirGood.entry]);
  const { entry } = await accounts.approve(theirProposal, [ada!, grace!]);
  rows.push({
    attempt: "Signatures for one Safe, used on another with the same owners",
    expected: ["NotApproved"],
    receipt: await stellar.sendAnyway(theirPrice, theirs, [entry]),
  });
  return rows;
}

function table(rows: Row[]): string {
  const lines = rows.map(({ attempt, receipt, note }) => {
    const result = receipt.failure
      ? `Refused: \`${receipt.failure.name}\`. ${explanations[receipt.failure.name] ?? ""}`
      : `Accepted: ${note}`;
    return `| ${attempt} | ${result} | [transaction](${transactionLink(receipt)}) |`;
  });
  return ["| Attempt | Result | On Stellar |", "| --- | --- | --- |", ...lines].join("\n");
}

const [ethereum, safe] = await Promise.all([lieAboutEthereum(), lieToTheSafe()]);
let wrong = 0;
for (const { attempt, expected, receipt } of [...ethereum, ...safe]) {
  const name = receipt.failure?.name;
  const right = expected.length === 0 ? !name : name !== undefined && expected.includes(name);
  if (!right) wrong++;
  console.log(`${right ? "ok   " : "WRONG"} ${attempt.padEnd(64)} ${name ?? "accepted"}  ${transactionLink(receipt)}`);
}
if (wrong > 0) throw new Error(`${wrong} attempts did not end as expected`);
await writeFile(
  new URL("docs/ATTACKS.md", root),
  `# Attempts to cheat

Sent to Stellar's test network by \`npm run attacks\` on ${new Date().toISOString().slice(0, 10)}. Each one is in the ledger; the refused
ones as failed transactions.

## Lies about Ethereum

The question is how much USDC an address on Ethereum has.

${table(ethereum)}

## Lies to a Safe's account

The Safe has three owners and wants two signatures. The refusals come from the Safe's own code,
running on Stellar, except where it says otherwise.

${table(safe)}
`,
);
