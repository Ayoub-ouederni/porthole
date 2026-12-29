/** Why the Safe must be asked every time: an owner who left. */
import { useEffect, useState } from "preact/hooks";
import { revertReason } from "../../packages/kit/src/abi.ts";
import { toHex } from "../../packages/kit/src/bytes.ts";
import { readRemoval, replay, type Removal, type Witness } from "../../packages/kit/src/removal.ts";
import * as codec from "../../packages/kit/src/scval.ts";
import { useShared, useTask } from "./context.ts";
import { engine, fetchJson } from "./demo.ts";
import { EthereumAddress, Link, short, StellarTransaction, Trouble } from "./parts.tsx";

/** Empty until `scripts/record-removal.ts` has seen a removal. Then the page says nothing of it. */
const [recording] = Object.values(
  import.meta.glob<string>("../../recordings/removal.json", { query: "?url", import: "default", eager: true }),
);

export const Left = () => (recording ? <Recorded url={recording} /> : null);

function Recorded({ url }: { url: string }) {
  const [removal, setRemoval] = useState<Removal | null>(null);
  const load = useTask();
  const read = () => load.run(async () => setRemoval(readRemoval(await fetchJson(url))));
  useEffect(() => void read(), []);
  return (
    <section id="left">
      <h2>When an owner leaves</h2>
      <p>
        A second set of keys on Stellar would still know them. Here nothing is copied: once Ethereum has removed an
        owner and the block is final, the signature is worthless on Stellar too. Nobody staged this. It is somebody
        else's Safe on Ethereum, seen before and after.
      </p>
      {load.trouble && <Trouble error={load.trouble} retry={read} />}
      {removal && <Story removal={removal} />}
    </section>
  );
}

function Story({ removal }: { removal: Removal }) {
  const { safe, owner, block, transaction, before, after } = removal;
  return (
    <>
      <ol class="story">
        <Moment removal={removal} witness={before} verdict="Accepted" />
        <li class="event">
          <strong>Block {block.toLocaleString("en")}</strong>
          <span>
            The Safe <EthereumAddress network="mainnet" address={safe} /> removes{" "}
            <EthereumAddress network="mainnet" address={owner} />.{" "}
            <Link href={`https://etherscan.io/tx/${transaction}`}>See it on Ethereum</Link>
          </span>
        </li>
        <Moment removal={removal} witness={after} verdict="Refused" />
      </ol>
      <p class="note">
        Asked was <code>checkSignatures</code> of the Safe, for{" "}
        {removal.executed === transaction ? "this very transaction" : "its earlier transaction"}{" "}
        <code title={removal.safeTxHash}>{short(removal.safeTxHash)}</code>, with the signatures it was executed with.
        GS026 is the Safe's own code for "Invalid owner provided".
      </p>
    </>
  );
}

function Moment({ removal, witness, verdict }: { removal: Removal; witness: Witness; verdict: string }) {
  const { show } = useShared();
  const [replayed, setReplayed] = useState<string | null>(null);
  const task = useTask();
  const { answer, transaction, signers, evidence } = witness;
  const text = answer.outcome === "Reverted" ? revertReason(answer.data) : null;
  const again = () =>
    task.run(async () => {
      show({ scene: "sea", cover: "open", busy: true, headline: "", detail: "Asking again", signers: null });
      const run = await replay(engine(), removal, witness);
      const now = run.value && codec.answer.decode(run.value);
      const same = now?.outcome === answer.outcome && toHex(now.data) === toHex(answer.data);
      setReplayed(same ? "Same answer on this computer." : `Another answer: ${run.failure?.name ?? now?.outcome}`);
      const lamps = evidence.updates.at(-1)?.participation ?? signers;
      show({ busy: false, cover: text ? "shut" : "open", headline: text ?? verdict, detail: "", signers: lamps });
    });
  return (
    <li class={answer.outcome === "Returned" ? "paid" : "refused"}>
      <strong>
        {verdict}
        {text && ` (${text})`}
      </strong>
      <span>
        at block {answer.block.toLocaleString("en")}, signed by {signers} validators.{" "}
        <StellarTransaction hash={transaction}>See it on Stellar</StellarTransaction>
        {replayed ? (
          ` ${replayed}`
        ) : (
          <button type="button" class="quiet" disabled={task.busy} onClick={again}>
            {task.busy ? "Asking…" : "Ask again here"}
          </button>
        )}
      </span>
      {task.trouble && <Trouble error={task.trouble} retry={again} />}
    </li>
  );
}
