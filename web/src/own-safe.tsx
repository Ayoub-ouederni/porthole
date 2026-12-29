/** The same payment with the visitor's own Safe. */
import { StrKey } from "@stellar/stellar-sdk";
import { useState } from "preact/hooks";
import { decodeResult, encodeCall, parseFunction } from "../../packages/kit/src/abi.ts";
import { fromHex, toHex } from "../../packages/kit/src/bytes.ts";
import { Refusal } from "../../packages/kit/src/demo.ts";
import { formatAmount, parseAmount } from "../../packages/kit/src/format.ts";
import { DEFAULT_GAS } from "../../packages/kit/src/porthole.ts";
import { demoSafe, payees } from "../../packages/kit/src/questions.ts";
import { readSignature, transfer, type Proposal, type Signature } from "../../packages/kit/src/safe.ts";
import type { Receipt } from "../../packages/kit/src/stellar.ts";
import { useShared, useTask } from "./context.ts";
import { EthereumAddress, Fact, reason, StellarContract, StellarTransaction, Trouble } from "./parts.tsx";
import { hasWallet, signWithWallet } from "./wallet.ts";

type NetworkName = "mainnet" | "sepolia";

interface Found {
  network: NetworkName;
  safe: Uint8Array;
  owners: string[];
  threshold: number;
  account: string;
  open: boolean;
  balance: bigint;
}

/** What the account gets from this page, in XLM. The coins come from the test network's Friendbot. */
const GIFT = 1_000n;
const XLM = 10_000_000n;

export function OwnSafe() {
  const { demo } = useShared();
  const [network, setNetwork] = useState<NetworkName>("mainnet");
  const [address, setAddress] = useState("");
  const [found, setFound] = useState<Found | null>(null);
  const task = useTask();
  if (demo.recordedAt) return null;

  const accounts = network === "mainnet" ? demo.mainnetAccounts : demo.accounts;
  /** Reads the Safe on Ethereum, through Porthole like everything else. */
  const read = async (safe: Uint8Array, signature: string) => {
    const fn = parseFunction(signature);
    const call = { from: new Uint8Array(20), to: safe, data: encodeCall(fn, []), gas: DEFAULT_GAS };
    const { answer, run } = await demo.portholes[network].ask(call);
    if (!answer) throw new Refusal(run);
    if (answer.outcome !== "Returned" || answer.data.length === 0) throw new Error("There is no Safe at this address.");
    return decodeResult(fn, answer.data)[0]!;
  };
  const look = async () => {
    if (!/^0x[0-9a-fA-F]{40}$/.test(address)) throw new Error("An Ethereum address starts with 0x and has 40 more digits.");
    const safe = fromHex(address);
    const [owners, threshold, account] = await Promise.all([
      read(safe, "getOwners()(address[])"),
      read(safe, "getThreshold()(uint256)"),
      accounts.address(safe),
    ]);
    const [open, balance] = await Promise.all([accounts.isOpen(account), demo.balance(account)]);
    setFound({ network, safe, owners: (owners as Uint8Array[]).map(toHex), threshold: Number(threshold), account, open, balance });
  };
  const find = () =>
    task.run(async () => {
      setFound(null);
      await look();
    });
  const open = () =>
    task.run(async () => {
      const receipt = await accounts.open(found!.safe);
      if (receipt.failure) throw new Error(reason(receipt.failure));
      await demo.give(found!.account, GIFT * XLM);
      await look();
    });

  return (
    <section id="own-safe">
      <h2>Bring your own Safe</h2>
      <p>
        Every Safe has an account on Stellar already. Its address follows from the Safe's, so it can be paid even before
        somebody opens it. This is Stellar's test network: the coins are worthless, but your Safe is asked for real, and
        nothing happens on Ethereum.
      </p>
      <form
        class="own"
        onSubmit={(event) => {
          event.preventDefault();
          void find();
        }}
      >
        <label>
          Network of the Safe
          <select
            value={network}
            onChange={({ currentTarget }) => {
              setNetwork(currentTarget.value as NetworkName);
              setFound(null);
            }}
          >
            <option value="mainnet">Ethereum</option>
            <option value="sepolia">Sepolia, Ethereum's test network</option>
          </select>
        </label>
        <label>
          Address of the Safe
          <input
            value={address}
            placeholder={demoSafe.address}
            spellcheck={false}
            autocomplete="off"
            onInput={({ currentTarget }) => setAddress(currentTarget.value.trim())}
          />
        </label>
        <button type="submit" class="main" disabled={task.busy}>
          {task.busy && !found ? "Asking the Safe…" : "Find its account"}
        </button>
      </form>
      {task.trouble && <Trouble error={task.trouble} retry={found ? open : find} />}
      {found && (
        <>
          <dl class="facts">
            <Fact name="Owners">
              <ul class="plain">
                {found.owners.map((owner) => (
                  <li key={owner}>
                    <EthereumAddress network={found.network} address={owner} />
                  </li>
                ))}
              </ul>
            </Fact>
            <Fact name="Signatures needed">{found.threshold}</Fact>
            <Fact name="Account on Stellar">
              <StellarContract address={found.account} />
            </Fact>
            <Fact name="Balance">{formatAmount(found.balance, 7)} XLM</Fact>
          </dl>
          {!found.open && (
            <button type="button" class="main" disabled={task.busy} onClick={open}>
              {task.busy ? "Opening…" : `Open it, with ${GIFT.toLocaleString("en")} test XLM`}
            </button>
          )}
          {found.open && <OwnPayment key={found.account} found={found} refresh={look} />}
        </>
      )}
    </section>
  );
}

function OwnPayment({ found, refresh }: { found: Found; refresh(): Promise<void> }) {
  const { demo, show } = useShared();
  const [to, setTo] = useState(payees[0]!.address);
  const [amount, setAmount] = useState("5");
  const [proposal, setProposal] = useState<Proposal | null>(null);
  const [signatures, setSignatures] = useState<Signature[]>([]);
  const [pasted, setPasted] = useState("");
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const task = useTask();
  const accounts = found.network === "mainnet" ? demo.mainnetAccounts : demo.accounts;

  const forget = () => {
    setProposal(null);
    setSignatures([]);
    setReceipt(null);
  };
  const prepare = () =>
    task.run(async () => {
      forget();
      if (!StrKey.isValidEd25519PublicKey(to) && !StrKey.isValidContract(to)) throw new Error("This is not a Stellar address.");
      const payment = transfer(demo.xlm, found.account, to, parseAmount(amount, 7));
      setProposal(await accounts.propose(found.safe, found.account, payment));
    });
  const add = (hex: string) => {
    const signature = readSignature(proposal!.safeMessage, fromHex(hex));
    const owner = toHex(signature.owner);
    if (!found.owners.includes(owner)) throw new Error(`${owner} signed, and is not an owner of this Safe.`);
    setSignatures((all) => [...all.filter((other) => toHex(other.owner) !== owner), signature]);
  };
  const sign = () => task.run(async () => add(await signWithWallet(proposal!.safeMessageData)));
  const paste = () =>
    task.run(async () => {
      add(pasted.trim());
      setPasted("");
    });
  const pay = () =>
    task.run(async () => {
      show({ scene: "harbour", cover: "open", busy: true, headline: "", detail: "Asking your Safe", signers: null });
      const { run, entry, evidence, ...approved } = await accounts.approve(proposal!, signatures);
      const signers = evidence.updates.at(-1)?.participation ?? approved.signers;
      const sent = run.failure ? null : await accounts.send(proposal!, entry);
      const failure = run.failure ?? sent!.failure;
      if (failure) {
        show({ busy: false, cover: "shut", headline: failure.name, detail: "", signers });
        throw new Error(reason(failure));
      }
      show({ busy: false, headline: `${amount} XLM`, detail: "paid by your Safe", signers });
      setReceipt(sent);
      await refresh();
    });

  return (
    <div class="slip">
      <h3>Pay with it</h3>
      <div class="own">
        <label>
          To
          <input
            value={to}
            spellcheck={false}
            onInput={({ currentTarget }) => {
              setTo(currentTarget.value.trim());
              forget();
            }}
          />
        </label>
        <label>
          XLM
          <input
            value={amount}
            inputMode="decimal"
            onInput={({ currentTarget }) => {
              setAmount(currentTarget.value.trim());
              forget();
            }}
          />
        </label>
      </div>
      {!proposal && (
        <button type="button" class="main" disabled={task.busy} onClick={prepare}>
          {task.busy ? "Preparing…" : "Prepare it"}
        </button>
      )}
      {proposal && !receipt && (
        <>
          <p class="action">{proposal.request.actions.join(", ")}</p>
          <p class="note">
            Signed by {signatures.length} of {found.threshold}. Your wallet will show a <code>SafeMessage</code> with
            the hash <code class="long">{toHex(proposal.request.hash)}</code>. The approval is good for one hour.
          </p>
          <div class="buttons">
            <button type="button" class="main" disabled={task.busy || signatures.length < found.threshold} onClick={pay}>
              Pay
            </button>
            {hasWallet() ? (
              <button type="button" class="quiet" disabled={task.busy} onClick={sign}>
                Sign with my wallet
              </button>
            ) : (
              <span class="note">No Ethereum wallet was found in this browser.</span>
            )}
          </div>
          <details>
            <summary>Another owner signs somewhere else</summary>
            <div class="own">
              <label>
                What they sign, for <code>eth_signTypedData_v4</code>
                <textarea readOnly rows={3} value={JSON.stringify(proposal.safeMessageData)} />
              </label>
              <label>
                Their signature
                <input
                  value={pasted}
                  placeholder="0x…"
                  spellcheck={false}
                  onInput={({ currentTarget }) => setPasted(currentTarget.value)}
                />
              </label>
              <button type="button" class="quiet" disabled={task.busy || pasted === ""} onClick={paste}>
                Add it
              </button>
            </div>
          </details>
        </>
      )}
      {task.trouble && <Trouble error={task.trouble} retry={proposal ? pay : prepare} />}
      {receipt?.transaction && (
        <p>
          <strong>Paid.</strong> <StellarTransaction hash={receipt.transaction}>See the transaction</StellarTransaction>,
          for {formatAmount(receipt.fee, 7)} XLM.{" "}
          <button type="button" class="quiet" onClick={forget}>
            Another payment
          </button>
        </p>
      )}
    </div>
  );
}
