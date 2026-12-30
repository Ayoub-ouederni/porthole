/** The conversation with a wallet, as MetaMask 13 leads it. */
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import type { TypedData } from "../../packages/kit/src/safe.ts";
import { hasWallet, signWithWallet } from "../src/wallet.ts";

const STRANGER = "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266";
const ADA = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8";
const GRACE = "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc";
const data = { domain: { chainId: 11155111 }, message: { message: "0x01" } } as unknown as TypedData;

type Reply = unknown | ((params: unknown[]) => unknown);

/** A wallet that answers from a list, and what it was asked. */
function wallet(replies: Record<string, Reply>): string[] {
  const asked: string[] = [];
  const request = async ({ method, params = [] }: { method: string; params?: unknown[] }) => {
    asked.push(method);
    const reply = replies[method];
    return typeof reply === "function" ? reply(params) : reply;
  };
  Object.assign(globalThis, { window: { ethereum: { request } } });
  return asked;
}

/** MetaMask fails with plain objects. */
const fails = (code: number, message: string) => () => Promise.reject({ code, message });
const signs = ([account]: unknown[]) => `signed by ${account}`;

afterEach(() => void Object.assign(globalThis, { window: {} }));

test("signs with the owner whom the visitor used last", async () => {
  const asked = wallet({ eth_requestAccounts: [STRANGER, GRACE, ADA], eth_chainId: "0xaa36a7", eth_signTypedData_v4: signs });
  assert.equal(await signWithWallet(data, [ADA, GRACE]), `signed by ${GRACE}`);
  assert.deepEqual(asked, ["eth_requestAccounts", "eth_chainId", "eth_signTypedData_v4"]);
});

test("asks for another account if the known ones do not count, and for the right network", async () => {
  let isSwitched = false;
  const asked = wallet({
    eth_requestAccounts: [STRANGER],
    wallet_requestPermissions: [],
    eth_accounts: [ADA.replace("c8", "C8"), STRANGER],
    eth_chainId: "0x1",
    wallet_switchEthereumChain: ([chain]: unknown[]) => {
      assert.deepEqual(chain, { chainId: "0xaa36a7" });
      isSwitched = true;
    },
    eth_signTypedData_v4: signs,
  });
  assert.equal(await signWithWallet(data, [ADA]), `signed by ${ADA.replace("c8", "C8")}`);
  assert.ok(isSwitched);
  assert.equal(asked.length, 6);
});

test("never lets a stranger sign", async () => {
  const asked = wallet({ eth_requestAccounts: [STRANGER], wallet_requestPermissions: [], eth_accounts: [STRANGER] });
  await assert.rejects(signWithWallet(data, [ADA]), /None of the accounts/);
  assert.ok(!asked.includes("eth_signTypedData_v4"));
});

test("says in words what a wallet answers with an object", async () => {
  const known = { eth_requestAccounts: [ADA], eth_chainId: "0xaa36a7" };
  wallet({ ...known, eth_signTypedData_v4: fails(4001, "MetaMask Message Signature: User denied message signature.") });
  await assert.rejects(signWithWallet(data, [ADA]), { message: "You refused in your wallet, so nothing was signed." });
  wallet({ eth_requestAccounts: fails(-32002, "Already processing eth_requestAccounts. Please wait.") });
  await assert.rejects(signWithWallet(data, [ADA]), /already asking/);
  wallet({ ...known, eth_signTypedData_v4: fails(-32603, "Internal error") });
  await assert.rejects(signWithWallet(data, [ADA]), { message: "Your wallet says: Internal error" });
  wallet({ ...known, eth_signTypedData_v4: () => Promise.reject(undefined) });
  await assert.rejects(signWithWallet(data, [ADA]), /did not say why/);
});

test("knows whether there is a wallet", () => {
  assert.equal(hasWallet(), false);
  wallet({});
  assert.equal(hasWallet(), true);
});
