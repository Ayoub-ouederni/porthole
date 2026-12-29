/** Second step: evidence that was tampered with. */
import { useEffect, useState } from "preact/hooks";
import type { Tampered } from "../../packages/kit/src/demo.ts";
import { toHex } from "../../packages/kit/src/bytes.ts";
import { questions } from "../../packages/kit/src/questions.ts";
import { changes, lies, type Change, type Lie } from "../../packages/kit/src/tamper.ts";
import { useShared, useTask } from "./context.ts";
import { plural, reason, Trouble } from "./parts.tsx";

const question = questions[0]!;
/** Bytes to show on each side of a change. */
const AROUND = 5;

interface Told extends Tampered {
  changes: Change[];
}

export function Lies() {
  const { demo, show } = useShared();
  const [told, setTold] = useState<Told | null>(null);
  const [chosen, setChosen] = useState<Lie | null>(null);
  const task = useTask();
  useEffect(() => {
    setTold(null);
    setChosen(null);
  }, [demo]);

  const tell = (lie: Lie) => {
    setChosen(lie);
    return task.run(async () => {
      setTold(null);
      show({ scene: "sea", cover: "open", busy: true, headline: "", detail: "Sending the lie", signers: null });
      const honest = await demo.wholeEvidence(question);
      const result = await demo.tell(lie, question, honest);
      const evidence = lie.tell(honest.evidence, honest.number);
      setTold({ ...result, changes: changes(honest.evidence, evidence) });
      const signers = evidence.updates.at(-1)?.participation ?? null;
      const { failure } = result.run;
      if (failure) show({ busy: false, cover: "shut", headline: failure.name, detail: "", signers });
      else show({ busy: false, headline: "no effect", detail: "", signers });
    });
  };

  return (
    <section id="lie">
      <h2>Now lie to it</h2>
      <p>
        The servers that deliver the proof are not trusted, and neither is this page. Change what they send, and the
        contract shuts.
      </p>
      <div class="choices" role="group" aria-label="Lies">
        {lies.map((lie) => (
          <button
            type="button"
            key={lie.id}
            aria-pressed={chosen === lie}
            disabled={task.busy}
            onClick={() => tell(lie)}
          >
            {lie.title}
            <small>{lie.description}</small>
          </button>
        ))}
      </div>
      {task.trouble && chosen && <Trouble error={task.trouble} retry={() => tell(chosen)} />}
      {told && <Outcome told={told} />}
    </section>
  );
}

function Outcome({ told: { outcome, run, changes } }: { told: Told }) {
  const [first] = changes;
  return (
    <div class={`result ${outcome}`}>
      {outcome === "refused" && (
        <p>
          <strong>{run.failure!.name}</strong> {reason(run.failure!)}
        </p>
      )}
      {outcome === "harmless" && (
        <p>
          <strong>No effect</strong> The contract has checked this block before. It does not look at news about it, true
          or false, and the answer is still the right one.
        </p>
      )}
      {outcome === "fooled" && (
        <p>
          <strong>Porthole was fooled</strong> This must not happen. Please report it.
        </p>
      )}
      {first && (
        <figure class="bytes">
          <figcaption>
            {first.part}, from byte {first.offset.toLocaleString("en")}
            {changes.length > 1 && `, and ${plural(changes.length - 1, "more piece")}`}
          </figcaption>
          <Bytes label="sent by the server" change={first} bytes={first.before} />
          <Bytes label="sent to the contract" change={first} bytes={first.after} />
        </figure>
      )}
    </div>
  );
}

function Bytes({ label, change, bytes }: { label: string; change: Change; bytes: Uint8Array }) {
  const start = Math.max(0, change.offset - AROUND);
  const cells = [...bytes.slice(start, change.offset + AROUND + 1)];
  return (
    <p>
      <span>{label}</span>
      <code>
        {start > 0 && "… "}
        {cells.map((byte, index) => {
          const position = start + index;
          const text = toHex(Uint8Array.of(byte)).slice(2);
          return change.before[position] === change.after[position] ? `${text} ` : <mark key={position}>{text}</mark>;
        })}
        …
      </code>
    </p>
  );
}
