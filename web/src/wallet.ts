/** Signing with the visitor's own Ethereum wallet, as far as this page needs it (EIP-1193). */
import type { TypedData } from "../../packages/kit/src/safe.ts";

interface Provider {
  request(request: { method: string; params?: unknown[] }): Promise<unknown>;
}

const provider = (): Provider | undefined => (window as { ethereum?: Provider }).ethereum;

export const hasWallet = (): boolean => provider() !== undefined;

/** Asks the wallet to sign typed data. Resolves to the signature in hex. */
export async function signWithWallet(data: TypedData): Promise<string> {
  const wallet = provider();
  if (!wallet) throw new Error("There is no Ethereum wallet in this browser");
  const [account] = (await wallet.request({ method: "eth_requestAccounts" })) as string[];
  // Wallets refuse to sign for a network that they are not on.
  const chainId = `0x${Number(data.domain.chainId).toString(16)}`;
  await wallet.request({ method: "wallet_switchEthereumChain", params: [{ chainId }] });
  return (await wallet.request({
    method: "eth_signTypedData_v4",
    params: [account, JSON.stringify(data)],
  })) as string;
}
