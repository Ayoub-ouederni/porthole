/** The same payment with the visitor's own Safe. */
import { StrKey } from "@stellar/stellar-sdk";
import { useEffect, useRef, useState } from "preact/hooks";
import { decodeResult, formatAddress, readAddress } from "../../packages/kit/src/abi.ts";
import { fromHex, toHex } from "../../packages/kit/src/bytes.ts";
import { Refusal } from "../../packages/kit/src/errors.ts";
import { formatAmount, parseAmount } from "../../packages/kit/src/format.ts";
import { readLink, writeLink, type SharedPayment } from "../../packages/kit/src/payment-link.ts";
import { demoSafe, payees, questionCall } from "../../packages/kit/src/questions.ts";
import { readSignature, readTransfer, transfer, type Proposal, type Signature } from "../../packages/kit/src/safe.ts";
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

/** A payment that came with a link, after the account described it again. */
interface Received {
  to: string;
  amount: string;
  proposal: Proposal;
  signatures: Signature[];
}

/** What the account gets from this page, in XLM. The coins come from the test network's Friendbot. */
const GIFT = 1_000n;
const XLM = 10_000_000n;

export function OwnSafe() {
  const { demo } = useShared();
  const [network, setNetwork] = useState<NetworkName>("mainnet");
  const [address, setAddress] = useState("");
  const [found, setFound] = useState<Found | null>(null);
  const [received, setReceived] = useState<Received | null>(null);
  const section = useRef<HTMLElement>(null);
  const task = useTask();

  const accountsOn = (network: NetworkName) => (network === "mainnet" ? demo.mainnetAccounts : demo.accounts);
  /** Reads the Safe on Ethereum, through Porthole like everything else. */
  const read = async (network: NetworkName, safe: Uint8Array, signature: string) => {
    const { fn, call } = questionCall({ network, contract: toHex(safe), function: signature, args: [] });
    const { answer, run } = await demo.portholes[network].ask(call);
    if (!answer) throw Refusal.of(run);
    if (answer.outcome !== "Returned" || answer.data.length === 0) throw new Error("There is no Safe at this address.");
    return decodeResult(fn, answer.data)[0]!;
  };
  const look = async (network: NetworkName, safe: Uint8Array): Promise<Found> => {
    const accounts = accountsOn(network);
    const [owners, threshold, account] = await Promise.all([
      read(network, safe, "getOwners()(address[])"),
      read(network, safe, "getThreshold()(uint256)"),
      accounts.address(safe),
    ]);
    const [open, balance] = await Promise.all([accounts.isOpen(account), demo.balance(account)]);
    const found = { network, safe, owners: (owners as Uint8Array[]).map(toHex), threshold: Number(threshold), account, open, balance };
    setFound(found);
    return found;
  };
  const refresh = async () => void (await look(found!.network, found!.safe));
  const clear = () => {
    setFound(null);
    setReceived(null);
  };
  const find = () =>
    task.run(async () => {
      clear();
      if (!/^0x[0-9a-fA-F]{40}$/.test(address)) throw new Error("An Ethereum address starts with 0x and has 40 more digits.");
      await look(network, readAddress(address));
    });
  const open = () =>
    task.run(async () => {
      const receipt = await accountsOn(found!.network).open(found!.safe);
      if (receipt.failure) throw new Error(reason(receipt.failure));
      await demo.give(found!.account, GIFT * XLM);
      await refresh();
    });

  /** The payment in a link. The account says anew what it is; the link is not believed. */
  const receive = async (found: Found, { entry, signatures }: SharedPayment) => {
    if (!found.open) throw new Refusal("AccountNotOpen");
    const proposal = await accountsOn(found.network).restore(found.safe, entry);
    const payment = readTransfer(proposal.invocation);
    if (payment?.token !== demo.xlm || payment.from !== found.account) throw new Refusal("NotAPayment");
    setReceived({
      to: payment.to,
      amount: formatAmount(payment.amount, 7).replaceAll(",", ""),
      proposal,
      signatures: signatures.reduce<Signature[]>((all, bytes) => withSignature(all, found, proposal, bytes), []),
    });
  };
  const follow = () =>
    task.run(async () => {
      if (/[#&](safe|pay)=/.test(location.hash)) section.current?.scrollIntoView();
      const link = readLink(location.hash);
      if (!link) return;
      clear();
      setNetwork(link.network);
      setAddress(formatAddress(link.safe));
      const found = await look(link.network, link.safe);
      if (link.payment) await receive(found, link.payment);
    });
  useEffect(() => {
    if (demo.recordedAt) return;
    void follow();
    addEventListener("hashchange", follow);
    return () => removeEventListener("hashchange", follow);
  }, [demo]);
  if (demo.recordedAt) return null;

  return (
    <section id="own-safe" ref={section}>
      <h2>Bring your own Safe</h2>
      <p>
        Every Safe has an account on Stellar already. Its address follows from the Safe's, so it can be paid even before
        somebody opens it. Here it pays with demonstration money on Stellar's test network, while your Safe is asked for
        real and nothing changes on Ethereum.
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
              clear();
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
      {task.trouble && <Trouble error={task.trouble} retry={!found ? find : found.open ? follow : open} own />}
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
          {found.open && (
            <OwnPayment key={received ? toHex(received.proposal.payload) : found.account} found={found} received={received} refresh={refresh} />
          )}
        </>
      )}
    </section>
  );
}

/** Adds a signature, or refuses one that does not count. Every owner has one. */
function withSignature(all: Signature[], { owners }: Found, proposal: Proposal, bytes: Uint8Array): Signature[] {
  const signature = readSignature(proposal.safeMessage, bytes);
  const owner = toHex(signature.owner);
  if (!owners.includes(owner)) throw new Error(`${owner} signed, and is not an owner of this Safe.`);
  return [...all.filter((other) => toHex(other.owner) !== owner), signature];
}

interface OwnPaymentProps {
  found: Found;
  received: Received | null;
  refresh(): Promise<void>;
}

function OwnPayment({ found, received, refresh }: OwnPaymentProps) {
  const { demo, show } = useShared();
  const [to, setTo] = useState(received?.to ?? payees[0]!.address);
  const [amount, setAmount] = useState(received?.amount ?? "5");
  const [proposal, setProposal] = useState<Proposal | null>(received?.proposal ?? null);
  const [signatures, setSignatures] = useState<Signature[]>(received?.signatures ?? []);
  const [pasted, setPasted] = useState("");
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const task = useTask();
  /** What to try again, once a payment is prepared. */
  const last = useRef<"sign" | "paste" | "pay">("pay");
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
    const bytes = fromHex(hex);
    setSignatures(withSignature(signatures, found, proposal!, bytes));
  };
  const sign = () =>
    task.run(async () => {
      last.current = "sign";
      const signed = signatures.map(({ owner }) => toHex(owner));
      const missing = found.owners.filter((owner) => !signed.includes(owner));
      add(await signWithWallet(proposal!.safeMessageData, missing));
    });
  const paste = () =>
    task.run(async () => {
      last.current = "paste";
      add(pasted.trim());
      setPasted("");
    });
  const pay = () =>
    task.run(async () => {
      last.current = "pay";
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

  /** The same payment with the signatures so far, for the next owner. */
  const link = () => {
    const payment = { entry: proposal!.entry, signatures: signatures.map(({ bytes }) => bytes) };
    return `${location.href.split("#")[0]}#${writeLink({ ...found, payment })}`;
  };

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
            the hash <code class="long">{toHex(proposal.request.hash)}</code>. The approval is good for one hour after it
            was prepared.
          </p>
          <div class="buttons">
            <button type="button" class="main" disabled={task.busy || signatures.length < found.threshold} onClick={pay}>
              Pay
            </button>
            {hasWallet() ? (
              <button type="button" class="quiet" disabled={task.busy || signatures.length >= found.threshold} onClick={sign}>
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
                Send them this link, with the payment and the signatures so far
                <textarea readOnly rows={3} value={link()} onFocus={({ currentTarget }) => currentTarget.select()} />
              </label>
              <label>
                <span>
                  Or what they sign, for <code>eth_signTypedData_v4</code>
                </span>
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
      {task.trouble && <Trouble error={task.trouble} retry={proposal ? { sign, paste, pay }[last.current] : prepare} own />}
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
