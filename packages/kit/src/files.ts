/** Two files of the repository that the npm package brings along. */
import deployments from "../../../deployments.json" with { type: "json" };
import { Engine } from "./engine.ts";

export { deployments };

const engineUrl = new URL("../../../wasm/stellar_host.wasm", import.meta.url);

/** Stellar's contract host. In Node it is read from the disk, in a browser from where the bundler put it. */
export async function loadEngine(from: URL | BufferSource = engineUrl): Promise<Engine> {
  if (!(from instanceof URL)) return Engine.load(from);
  if (from.protocol === "file:") {
    const { readFile } = await import("node:fs/promises");
    return Engine.load(await readFile(from));
  }
  const response = await fetch(from);
  if (!response.ok) throw new Error(`${from} answered ${response.status}`);
  return Engine.load(await response.arrayBuffer());
}
