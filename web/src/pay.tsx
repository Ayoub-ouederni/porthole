/** Third step: the owners of a Safe on Ethereum pay on Stellar. */
import { useEffect, useRef, useState } from "preact/hooks";
import { formatAmount } from "../../packages/kit/src/format.ts";
import { demoSafe, payees } from "../../packages/kit/src/questions.ts";
import type { Approved, Proposal } from "../../packages/kit/src/safe.ts";
import type { Failure, Receipt } from "../../packages/kit/src/stellar.ts";
import { useShared, useTask } from "./context.ts";
import { EthereumAddress, reason, short, StellarContract, StellarTransaction, Trouble } from "./parts.tsx";

const XLM = 10_000_000n;
const AMOUNTS = [25n, 100n, 250n];
const people = [...demoSafe.owners.map((owner) => ({ ...owner, role: "owner" })), { ...demoSafe.stranger, role: "not an owner" }];

interface Outcome {
  title: string;
  failure: Failure | null;
  receipt: Receipt | null;
}

export function Pay() {
  const { demo, show } = useShared();
  const [account, setAccount] = useState<{ address: string; balance: bigint } | null>(null);
  const [payee, setPayee] = useState(payees[0]!);
  const [amount, setAmount] = useState(AMOUNTS[0]!);
  const [signed, setSigned] = useState<string[]>([]);
  const [proposal, setProposal] = useState<Proposal | null>(null);
  const [used, setUsed] = useState<{ proposal: Proposal; approved: Approved } | null>(null);
  const [outcomes, setOutcomes] = useState<Outcome[]>([]);
  const task = useTask();
  const last = useRef<() => void>(() => {});

  const load = async () => {
    const address = await demo.safeAccount();
    setAccount({ address, balance: await demo.balance(address) });
  };
  const prepare = () => {
    last.current = prepare;
    return task.run(async () => {
      setProposal(null);
      setSigned([]);
      if (!account) await load();
      setProposal(await demo.propose(payee.address, amount * XLM));
    });
  };
  useEffect(() => void prepare(), [payee, amount]);

  const finish = async (title: string, failure: Failure | null, receipt: Receipt | null) => {
    setOutcomes((all) => [{ title, failure, receipt }, ...all]);
    if (failure) return show({ busy: false, cover: "shut", headline: failure.name, detail: "" });
    show({ busy: false, headline: `${amount} XLM`, detail: `paid to ${payee.name}` });
    await load();
  };

  const send = () => {
    last.current = send;
    return task.run(async () => {
      if (!proposal) return;
      const names = people.filter((person) => signed.includes(person.name)).map((person) => person.name);
      const title = names.length === 0 ? "Nobody signed" : `Signed by ${names.join(" and ")}`;
      show({ scene: "harbour", cover: "open", busy: true, headline: "", detail: "Asking the Safe", signers: null });
      const signatures = people
        .filter((person) => signed.includes(person.name))
        .map((person) => demo.sign(proposal, person.privateKey));
      const approved = await demo.accounts.approve(proposal, signatures);
      show({ signers: approved.evidence.updates.at(-1)?.participation ?? approved.signers });
      if (approved.run.failure) return finish(title, approved.run.failure, null);
      show({ detail: "Paying on Stellar" });
      const receipt = await demo.accounts.send(proposal, approved.entry);
      if (!receipt.failure) setUsed({ proposal, approved });
      await finish(title, receipt.failure, receipt);
    });
  };

  const again = () => {
    last.current = again;
    return task.run(async () => {
      if (!used) return;
      show({ scene: "harbour", cover: "open", busy: true, headline: "", detail: "Sending it again" });
      const receipt = await demo.accounts.send(used.proposal, used.approved.entry);
      await finish("The same approval again", receipt.failure, receipt);
    });
  };

  const toggle = (name: string) => {
    // Whoever signs will pay soon. If this fails, paying will say why.
    demo.stellar.prepare().catch(() => {});
    setSigned((names) => (names.includes(name) ? names.filter((other) => other !== name) : [...names, name]));
  };

  return (
    <section id="pay">
      <h2>Pay with the Safe</h2>
      <p>
        This Safe on Ethereum's test network has three owners and wants two signatures. It has an account on Stellar
        that obeys it: for every payment the account runs the Safe's own code and asks whether these signatures are
        good.
      </p>
      <dl class="facts">
        <div class="fact">
          <dt>Safe on Ethereum</dt>
          <dd>
            <EthereumAddress network="sepolia" address={demoSafe.address} />
          </dd>
        </div>
        <div class="fact">
          <dt>Its account on Stellar</dt>
          <dd>{account ? <StellarContract address={account.address} /> : "…"}</dd>
        </div>
        <div class="fact">
          <dt>Balance</dt>
          <dd>{account ? `${formatAmount(account.balance, 7)} XLM` : "…"}</dd>
        </div>
      </dl>

      <div class="order">
        <div class="choices row" role="group" aria-label="Pay whom">
          {payees.map((one) => (
            <button
              type="button"
              key={one.name}
              aria-pressed={one === payee}
              disabled={task.busy}
              onClick={() => setPayee(one)}
            >
              {one.name}
              <small>{short(one.address)}</small>
            </button>
          ))}
        </div>
        <div class="choices row" role="group" aria-label="How much">
          {AMOUNTS.map((one) => (
            <button
              type="button"
              key={String(one)}
              aria-pressed={one === amount}
              disabled={task.busy}
              onClick={() => setAmount(one)}
            >
              {String(one)} XLM
            </button>
          ))}
        </div>
      </div>

      <div class="slip">
        <h3>What the owners sign</h3>
        <p class="action">{proposal ? proposal.request.actions.join(", ") : "…"}</p>
        <p class="note">
          The account writes this text itself and refuses signatures for any other. The message also names the network
          and the account, and works once.
        </p>
        <div class="signers" role="group" aria-label="Who signs">
          {people.map(({ name, role }) => (
            <button
              type="button"
              key={name}
              aria-pressed={signed.includes(name)}
              disabled={task.busy || !proposal}
              onClick={() => toggle(name)}
            >
              <span class="name">{name}</span>
              <small>{role}</small>
            </button>
          ))}
        </div>
        <div class="buttons">
          <button type="button" class="main" disabled={task.busy || !proposal} onClick={send}>
            {task.busy && proposal ? "Working…" : "Pay"}
          </button>
          {used && (
            <button type="button" class="quiet" disabled={task.busy} onClick={again}>
              Send the last approval again
            </button>
          )}
        </div>
      </div>

      {task.trouble && <Trouble error={task.trouble} retry={() => last.current()} />}
      <ol class="outcomes" aria-live="polite">
        {outcomes.map(({ title, failure, receipt }, index) => (
          <li key={outcomes.length - index} class={failure ? "refused" : "paid"}>
            <strong>{failure ? failure.name : "Paid"}</strong>
            <span>
              {title}. {failure && reason(failure)}{" "}
              {!failure && receipt?.transaction && (
                <>
                  <StellarTransaction hash={receipt.transaction}>See the transaction</StellarTransaction>, for{" "}
                  {formatAmount(receipt.fee, 7)} XLM.
                </>
              )}
              {!failure && !receipt?.transaction && "In the recording, so nothing was sent."}
            </span>
          </li>
        ))}
      </ol>
      {demo.payment && (
        <p class="note">
          The same payment for real, on the day of the recording:{" "}
          <StellarTransaction hash={demo.payment.transaction}>transaction</StellarTransaction>.
        </p>
      )}
    </section>
  );
}
