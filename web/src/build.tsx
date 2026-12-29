/** For developers: how to use it, what it cannot do and what it builds on. */
import code from "../../examples/fund-size/src/lib.rs?raw";
import { useShared } from "./context.ts";
import { Fact, Link, StellarContract } from "./parts.tsx";

const REPOSITORY = "https://github.com/Ayoub-ouederni/porthole";
/** The example without its comments on top and its imports. */
const example = code.slice(code.indexOf("#[contractimpl]")).trim();

export function Build() {
  const { demo } = useShared();
  const { chains } = demo.deployments;
  return (
    <section id="build">
      <h2>Ask from your own contract</h2>
      <p>
        One call brings the light client up to date and gives the answer. This contract asks a token on Ethereum for its
        total supply. It is{" "}
        <Link href={`${REPOSITORY}/tree/main/examples/fund-size`}>in the repository, with a test</Link>. The TypeScript
        kit next to it collects the proof.
      </p>
      <pre tabIndex={0}>
        <code>{example}</code>
      </pre>
      <dl class="facts">
        <Fact name="Asks Ethereum">
          <StellarContract address={chains.mainnet.porthole} />
        </Fact>
        <Fact name="Asks Sepolia">
          <StellarContract address={chains.sepolia.porthole} />
        </Fact>
        <Fact name="Opens accounts for Safes on Ethereum">
          <StellarContract address={chains.mainnet.registry} />
        </Fact>
      </dl>
      <h3>What to know first</h3>
      <ul>
        <li>This version is for Stellar's test network. Do not give it real money.</li>
        <li>It sees Ethereum 13 to 20 minutes late, when a block is final, and refuses anything older than you allow.</li>
        <li>If Ethereum stops making blocks final, there are no answers and Safes cannot pay until it goes on.</li>
        <li>
          You trust Ethereum's sync committee: 512 validators, chosen at random every 27 hours. Two thirds must sign.
        </li>
        <li>It only reads. Nothing on Ethereum changes.</li>
      </ul>
      <h3>What came before</h3>
      <p>
        <Link href="https://github.com/rbeyzas/sahit">sahit</Link> verified Ethereum's sync committee and storage proofs
        on Stellar before us. <Link href="https://ethresear.ch/t/onchain-computation-proofs-for-evm/17804">alexeuler</Link>{" "}
        described running Ethereum code on proven state inside a contract. New here are the interpreter as a Stellar
        contract, proofs that something is absent, and a Stellar account that obeys a Safe.
      </p>
    </section>
  );
}
