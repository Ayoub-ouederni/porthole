/** Questions to Ethereum, those that the demo asks, and contracts whose code is worth saving on Stellar. */
import { encodeCall, parseFunction, parseValue, type AbiFunction } from "./abi.ts";
import { fromHex } from "./bytes.ts";
import { Refusal } from "./errors.ts";
import type { Network } from "./networks.ts";
import { DEFAULT_GAS } from "./porthole.ts";
import type { Call } from "./types.ts";

/** A question as people write it. */
export interface PlainQuestion {
  network: Network["name"];
  contract: string;
  /** In the notation of `abi.ts`. */
  function: string;
  args: string[];
}

export function questionCall({ contract, function: text, args }: PlainQuestion): { fn: AbiFunction; call: Call } {
  try {
    const fn = parseFunction(text);
    if (args.length !== fn.inputs.length) throw new Error(`${fn.signature} takes ${fn.inputs.length} arguments, not ${args.length}`);
    const data = encodeCall(fn, args.map((arg, index) => parseValue(fn.inputs[index]!, arg)));
    if (!/^0x[0-9a-fA-F]{40}$/.test(contract)) throw new Error(`"${contract}" is not an Ethereum address`);
    return { fn, call: { from: new Uint8Array(20), to: fromHex(contract), data, gas: DEFAULT_GAS } };
  } catch (error) {
    throw new Refusal("BadQuestion", error instanceof Error ? error.message : undefined);
  }
}

/** One of the demo's. */
export interface Question extends PlainQuestion {
  id: string;
  title: string;
  /** How to read the number that matters: its position in the answer, decimals and unit. */
  display?: { index: number; decimals: number; unit: string };
}

export const questions: Question[] = [
  {
    id: "usdc",
    network: "mainnet",
    title: "How much USDC does Circle's largest holder have?",
    contract: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
    function: "balanceOf(address)(uint256)",
    args: ["0x37305B1cD40574E4C5Ce33f8e8306Be057fD7341"],
    display: { index: 0, decimals: 6, unit: "USDC" },
  },
  {
    id: "buidl",
    network: "mainnet",
    title: "How large is BlackRock's BUIDL fund on Ethereum?",
    contract: "0x7712c34205737192402172409a8F7ccef8aA2AEc",
    function: "totalSupply()(uint256)",
    args: [],
    display: { index: 0, decimals: 6, unit: "BUIDL" },
  },
  {
    id: "eth-usd",
    network: "mainnet",
    title: "What does Chainlink say one ether costs?",
    contract: "0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419",
    function: "latestRoundData()(uint80,int256,uint256,uint256,uint80)",
    args: [],
    display: { index: 1, decimals: 8, unit: "USD" },
  },
];

/**
 * The Safe contracts that nearly all Safes share: versions 1.3.0, 1.4.1 and 1.5.0, each with and
 * without events for other chains, and the handlers that answer `isValidSignature`.
 */
export const safeContracts: string[] = [
  "0xd9Db270c1B5E3Bd161E8c8503c55cEABeE709552",
  "0x3E5c63644E683549055b9Be8653de26E0B4CD36E",
  "0xf48f2B2d2a534e402487b3ee7C18c33Aec0Fe5e4",
  "0x41675C099F32341bf84BFc5382aF534df5C7461a",
  "0x29fcB43b46531BcA003ddC8FCB67FFE91900C762",
  "0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99",
  "0xFf51A5898e281Db6DfC7855790607438dF2ca44b",
  "0xEdd160fEBBD92E350D4D398fb636302fccd67C7e",
  "0x3EfCBb83A4A7AfcB4F68D501E2c2203a38be77f4",
];

/** The Safe of the demo. Two of three owners must sign, and the development tool Hardhat publishes their keys. */
export const demoSafe = {
  network: "sepolia" as const,
  address: "0x12afBBF475ed8Bd12E3b922F418946C2f6780F09",
  owners: [
    { name: "Ada", privateKey: "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d" },
    { name: "Grace", privateKey: "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a" },
    { name: "Alan", privateKey: "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6" },
  ],
  /** Hardhat's first key. It is not an owner. */
  stranger: { name: "Mallory", privateKey: "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80" },
};

/** Whom the demo's Safe can pay. Accounts on the test network that nobody needs. */
export const payees = [
  { name: "Harbor Hosting", address: "GDEG67XZHBY4CCU2AD43CFPTH6V2EFJIKAK33XIAXMA2JY2HQJWIZIT2" },
  { name: "Lighthouse Audits", address: "GBEM4VRVARG47CJJEJAUKMHM3EBY3P3VMRDMEMC6AA5NHXTILULYIZWU" },
  { name: "Tide Design", address: "GC3G3A53HYOXGRC765SBCIVFLTTNZSRUTRLRAIUPUFCMXZ3LMVFGAMZD" },
];
