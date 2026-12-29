/** First step: a question to an Ethereum contract, answered on Stellar. */
import { useEffect, useState } from "preact/hooks";
import { formatValue } from "../../packages/kit/src/abi.ts";
import type { Asked } from "../../packages/kit/src/demo.ts";
import { formatAmount } from "../../packages/kit/src/format.ts";
import { questions, type Question } from "../../packages/kit/src/questions.ts";
import type { Receipt } from "../../packages/kit/src/stellar.ts";
import { useShared, useTask } from "./context.ts";
import { duration, EthereumAddress, Fact, plural, StellarTransaction, Trouble } from "./parts.tsx";

/** What Uniswap would pay for one ether. Its Quoter really swaps, and then takes everything back. */
const FIRST_OWN: Question = {
  id: "own",
  network: "mainnet",
  title: "Your own question",
  contract: "0xb27308f9F90D607463bb33eA1BeBb41C27CE5AB6",
  function: "quoteExactInputSingle(address,address,uint24,uint256,uint160)(uint256)",
  args: [
    "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2",
    "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
    "500",
    "1000000000000000000",
    "0",
  ],
};

/** The answer in full. */
function answerText({ question, values, answer }: Asked): string {
  if (answer.outcome !== "Returned") return answer.outcome === "Reverted" ? "It reverts" : "It stops";
  if (!question.display) return values.length === 0 ? "It returns nothing" : formatValue(values[0]!);
  const { index, decimals, unit } = question.display;
  return `${formatAmount(values[index] as bigint, decimals)} ${unit}`;
}

/** The answer as it fits in the glass. */
function glassText(asked: Asked): { headline: string; detail: string } {
  const block = `at Ethereum block ${asked.answer.block.toLocaleString("en")}`;
  const { display } = asked.question;
  if (!display || asked.answer.outcome !== "Returned") {
    const text = answerText(asked);
    return { headline: text.length > 24 ? `${text.slice(0, 22)}…` : text, detail: block };
  }
  const amount = formatAmount(asked.values[display.index] as bigint, display.decimals);
  return { headline: amount.replace(/(\.\d\d)\d+$/, "$1"), detail: `${display.unit} ${block}` };
}

export function Ask() {
  const { demo, show } = useShared();
  const [chosen, setChosen] = useState<Question>(questions[0]!);
  const [own, setOwn] = useState(FIRST_OWN);
  const [asked, setAsked] = useState<Asked | null>(null);
  const task = useTask();

  const ask = (question: Question) => {
    setChosen(question);
    return task.run(async () => {
      setAsked(null);
      show({ scene: "sea", cover: "open", busy: true, headline: "", detail: "Collecting the proof", signers: null });
      const result = await demo.ask(question);
      setAsked(result);
      show({ busy: false, ...glassText(result), signers: result.reply.participation ?? result.reply.signers });
    });
  };
  // The first answer is there without a click.
  useEffect(() => void ask(questions[0]!), []);

  const isOwn = chosen.id === FIRST_OWN.id;
  return (
    <section id="ask">
      <h2>Ask an Ethereum contract</h2>
      <p>
        A contract on Stellar runs the Ethereum contract's own code. Everything the code reads comes with a proof that
        leads to a block signed by Ethereum's validators.
      </p>
      <div class="choices" role="group" aria-label="Questions">
        {questions.map((question) => (
          <button
            type="button"
            key={question.id}
            aria-pressed={chosen.id === question.id}
            disabled={task.busy}
            onClick={() => ask(question)}
          >
            {question.title}
          </button>
        ))}
        <button type="button" aria-pressed={isOwn} disabled={task.busy} onClick={() => setChosen(own)}>
          Ask your own question
        </button>
      </div>
      {isOwn && <OwnQuestion question={own} change={setOwn} ask={() => ask(own)} busy={task.busy} />}
      {task.trouble && <Trouble error={task.trouble} retry={() => ask(isOwn ? own : chosen)} />}
      {asked && <Result asked={asked} />}
    </section>
  );
}

function Result({ asked }: { asked: Asked }) {
  const { demo } = useShared();
  const { question, values, answer, server, agrees, reply } = asked;
  const { proof } = reply.evidence;
  const bytes = [...proof.nodes, ...proof.codes].reduce((sum, item) => sum + item.length, 0);
  const now = (demo.recordedAt?.getTime() ?? Date.now()) / 1000;
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const task = useTask();
  const record = () =>
    task.run(async () => setReceipt(await demo.portholes[question.network].record(asked.call, reply.evidence)));
  return (
    <div class="result">
      <dl class="answers">
        <Fact name="The Stellar contract says">
          <strong>{answerText(asked)}</strong>
        </Fact>
        <Fact name="An Ethereum server says">
          <strong class={server && !agrees ? "wrong" : undefined}>
            {agrees ? "the same" : server ? "something else" : "nothing: none answered"}
          </strong>
        </Fact>
      </dl>
      {!question.display && values.length > 1 && (
        <ol class="values">
          {values.map((value, index) => (
            <li key={index}>
              <code>{formatValue(value)}</code>
            </li>
          ))}
        </ol>
      )}
      <dl class="facts">
        <Fact name="Contract">
          <EthereumAddress network={question.network} address={question.contract} />
        </Fact>
        <Fact name="State">
          {duration(now - Number(answer.timestamp))} old{demo.recordedAt && " when recorded"}
        </Fact>
        <Fact name="Signed by">{reply.signers} of 512 validators</Fact>
        <Fact name="Proof">
          {plural(proof.nodes.length, "piece")}, {(bytes / 1024).toFixed(1)} KB
        </Fact>
        <Fact name="Work">{(reply.run.instructions / 1e6).toFixed(1)} of 400 million instructions</Fact>
      </dl>
      {!demo.recordedAt && !receipt && (
        <p>
          This was a simulation, which is free.{" "}
          <button type="button" class="quiet" disabled={task.busy} onClick={record}>
            {task.busy ? "Writing it to the ledger…" : "Do it in a transaction"}
          </button>
        </p>
      )}
      {receipt?.transaction && (
        <p>
          <StellarTransaction hash={receipt.transaction}>The same answer in a transaction</StellarTransaction>, for{" "}
          {formatAmount(receipt.fee, 7)} XLM.
        </p>
      )}
      {task.trouble && <Trouble error={task.trouble} retry={record} />}
    </div>
  );
}

function OwnQuestion(props: { question: Question; change(question: Question): void; ask(): void; busy: boolean }) {
  const { question, change, ask, busy } = props;
  const { demo } = useShared();
  if (demo.recordedAt) return <p class="note">Your own questions need the network, and this is a recording.</p>;
  return (
    <form
      class="own"
      onSubmit={(event) => {
        event.preventDefault();
        ask();
      }}
    >
      <p class="note">
        Filled in for a start: how much USDC Uniswap pays for one ether, in millionths. Its code really makes the swap
        and then takes it back.
      </p>
      <label>
        Network
        <select
          value={question.network}
          onChange={({ currentTarget }) => change({ ...question, network: currentTarget.value as Question["network"] })}
        >
          <option value="mainnet">Ethereum</option>
          <option value="sepolia">Sepolia, Ethereum's test network</option>
        </select>
      </label>
      <label>
        Contract
        <input
          value={question.contract}
          spellcheck={false}
          onInput={({ currentTarget }) => change({ ...question, contract: currentTarget.value.trim() })}
        />
      </label>
      <label>
        Function, with what it takes and returns
        <input
          value={question.function}
          spellcheck={false}
          onInput={({ currentTarget }) => change({ ...question, function: currentTarget.value })}
        />
      </label>
      <label>
        Arguments, one per line
        <textarea
          rows={Math.max(2, question.args.length)}
          value={question.args.join("\n")}
          spellcheck={false}
          onInput={({ currentTarget }) => {
            const { value } = currentTarget;
            change({ ...question, args: value === "" ? [] : value.split("\n") });
          }}
        />
      </label>
      <button type="submit" class="main" disabled={busy}>
        Ask
      </button>
    </form>
  );
}
