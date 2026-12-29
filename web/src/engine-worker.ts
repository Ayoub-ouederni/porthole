/** Stellar's contract host in a thread of its own. One request after the other. */
import { Engine, type EngineRequest } from "../../packages/kit/src/engine.ts";
import hostUrl from "../../wasm/stellar_host.wasm?url";

const engine = fetch(hostUrl)
  .then((response) => response.arrayBuffer())
  .then((bytes) => Engine.load(bytes));

let queue: Promise<void> = Promise.resolve();
self.onmessage = ({ data }: MessageEvent<EngineRequest>) => {
  queue = queue.then(async () => {
    try {
      self.postMessage((await engine).invoke(data));
    } catch (error) {
      self.postMessage({ crash: error instanceof Error ? error.message : String(error) });
    }
  });
};
