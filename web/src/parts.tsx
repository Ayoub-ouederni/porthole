/** Small pieces that several sections use. */
import type { ComponentChildren } from "preact";
import { explanations } from "../../packages/kit/src/errors.ts";
import type { Failure } from "../../packages/kit/src/stellar.ts";
import { useShared } from "./context.ts";

const ETHERSCAN = { mainnet: "https://etherscan.io", sepolia: "https://sepolia.etherscan.io" };

export function Link({ href, children }: { href: string; children: ComponentChildren }) {
  return (
    <a href={href} target="_blank" rel="noreferrer">
      {children}
    </a>
  );
}

export const short = (name: string) => (name.length > 16 ? `${name.slice(0, 6)}…${name.slice(-4)}` : name);

export function EthereumAddress({ network, address }: { network: keyof typeof ETHERSCAN; address: string }) {
  return (
    <Link href={`${ETHERSCAN[network]}/address/${address}`}>
      <code title={address}>{short(address)}</code>
    </Link>
  );
}

export function StellarContract({ address }: { address: string }) {
  const { demo } = useShared();
  return (
    <Link href={`${demo.deployments.explorer}/contract/${address}`}>
      <code title={address}>{short(address)}</code>
    </Link>
  );
}

export function StellarTransaction({ hash, children }: { hash: string; children: ComponentChildren }) {
  const { demo } = useShared();
  return <Link href={`${demo.deployments.explorer}/tx/${hash}`}>{children}</Link>;
}

export const reason = (failure: Failure): string => explanations[failure.name] ?? failure.detail;

interface TroubleProps {
  error: Error;
  retry(): void;
  /** It is about the visitor's own Safe, which is not in the recording. */
  own?: boolean;
}

/** Something went wrong that is not a refusal. Mostly a public server that does not answer. */
export function Trouble({ error, retry, own = false }: TroubleProps) {
  const { demo, useRecording } = useShared();
  return (
    <div class="trouble" role="alert">
      <p>{error.message}</p>
      <button type="button" onClick={retry}>
        Try again
      </button>
      {!demo.recordedAt && !own && (
        <button type="button" onClick={useRecording}>
          Use the recording instead
        </button>
      )}
    </div>
  );
}

export function Fact({ name, children }: { name: string; children: ComponentChildren }) {
  return (
    <div class="fact">
      <dt>{name}</dt>
      <dd>{children}</dd>
    </div>
  );
}

export const plural = (count: number, one: string, many = `${one}s`) => `${count.toLocaleString("en")} ${count === 1 ? one : many}`;

/** `14 minutes`, from seconds. */
export function duration(seconds: number): string {
  if (seconds < 90) return plural(Math.round(seconds), "second");
  if (seconds < 90 * 60) return plural(Math.round(seconds / 60), "minute");
  if (seconds < 36 * 3600) return plural(Math.round(seconds / 3600), "hour");
  return plural(Math.round(seconds / 86400), "day");
}
