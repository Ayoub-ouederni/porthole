/** Signing with the visitor's own Ethereum wallet, as far as this page needs it (EIP-1193). */
import type { TypedData } from "../../packages/kit/src/safe.ts";

interface Provider {
  request(request: { method: string; params?: unknown[] }): Promise<unknown>;
}

const provider = (): Provider | undefined => (window as { ethereum?: Provider }).ethereum;

export const hasWallet = (): boolean => provider() !== undefined;

const REFUSED = 4001;
const ALREADY_ASKED = -32002;

/** Wallets fail with an object that is no `Error`, or with one whose text only programmers understand. */
function understood(error: unknown): Error {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  if (code === REFUSED) return new Error("You refused in your wallet, so nothing was signed.");
  if (code === ALREADY_ASKED) return new Error("Your wallet is already asking you something. Open it and answer there.");
  return new Error(typeof message === "string" && message ? `Your wallet says: ${message}` : "Your wallet failed and did not say why.");
}

/** Asks the wallet of one of the `signers`, addresses in small letters, to sign typed data. Resolves to the signature in hex. */
export async function signWithWallet(data: TypedData, signers: string[]): Promise<string> {
  const wallet = provider();
  if (!wallet) throw new Error("There is no Ethereum wallet in this browser");
  const ask = async <T>(method: string, ...params: unknown[]): Promise<T> => {
    try {
      return (await wallet.request({ method, params })) as T;
    } catch (error) {
      throw understood(error);
    }
  };
  // The one that the visitor used last comes first.
  const among = (accounts: string[]) => accounts.find((account) => signers.includes(account.toLowerCase()));

  let signer = among(await ask<string[]>("eth_requestAccounts"));
  if (!signer) {
    // A wallet names only the accounts that were once chosen for this page, whichever is open now.
    await ask("wallet_requestPermissions", { eth_accounts: {} });
    signer = among(await ask<string[]>("eth_accounts"));
  }
  if (!signer) throw new Error("None of the accounts that you chose in your wallet is an owner who still has to sign.");

  // Wallets refuse to sign for a network that they are not on.
  const chainId = `0x${Number(data.domain.chainId).toString(16)}`;
  if ((await ask<string>("eth_chainId")) !== chainId) await ask("wallet_switchEthereumChain", { chainId });
  return ask<string>("eth_signTypedData_v4", signer, JSON.stringify(data));
}
