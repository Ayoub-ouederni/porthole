/** Where Porthole runs on Stellar. `deployments.json` is written by `scripts/deploy.ts`. */
import type { PortholeAddresses } from "./porthole.ts";

export interface ChainDeployment extends PortholeAddresses {
  registry: string;
}

export interface Deployments {
  /** Name of the Stellar network. */
  network: string;
  passphrase: string;
  rpcs: string[];
  friendbot: string;
  explorer: string;
  deployedAt: string;
  precompiles: string;
  /** Keyed by the Ethereum network they follow. */
  chains: { mainnet: ChainDeployment; sepolia: ChainDeployment };
  /** SHA-256 of each contract's Wasm, which is how Stellar names it. */
  wasm: Record<string, string>;
}

export const testnet = {
  network: "testnet",
  passphrase: "Test SDF Network ; September 2015",
  rpcs: [
    "https://soroban-testnet.stellar.org",
    "https://soroban-rpc.testnet.stellar.gateway.fm",
    "https://rpc.ankr.com/stellar_testnet_soroban",
  ],
  friendbot: "https://friendbot.stellar.org",
  explorer: "https://stellar.expert/explorer/testnet",
};
