/** Opens the demo, live or recorded. */
import { Keypair } from "@stellar/stellar-sdk";
import deployments from "../../deployments.json" with { type: "json" };
import { Demo } from "../../packages/kit/src/demo.ts";
import type { EngineRequest, EngineResponse } from "../../packages/kit/src/engine.ts";
import type { Json } from "../../packages/kit/src/json.ts";
import type { Invoker } from "../../packages/kit/src/recorded.ts";
import demoUrl from "../../recordings/demo.json?url";

/** Pays the fees of whoever has this page open. Its test coins are free. */
export const openLive = (): Demo => Demo.live(deployments, Keypair.random());

/** Runs Stellar's contract host in another thread, so that the page stays smooth meanwhile. */
class EngineThread implements Invoker {
  readonly #worker = new Worker(new URL("./engine-worker.ts", import.meta.url), { type: "module" });
  readonly #waiting: { resolve(response: EngineResponse): void; reject(error: Error): void }[] = [];

  constructor() {
    this.#worker.onmessage = ({ data }: MessageEvent<EngineResponse | { crash: string }>) => {
      const next = this.#waiting.shift();
      if ("crash" in data) next?.reject(new Error(data.crash));
      else next?.resolve(data);
    };
  }

  invoke(request: EngineRequest): Promise<EngineResponse> {
    return new Promise((resolve, reject) => {
      this.#waiting.push({ resolve, reject });
      this.#worker.postMessage(request);
    });
  }
}

let thread: EngineThread | undefined;
export const engine = (): Invoker => (thread ??= new EngineThread());

export async function fetchJson(url: string): Promise<Json> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  return (await response.json()) as Json;
}

export const openRecorded = async (): Promise<Demo> => Demo.recorded(engine(), await fetchJson(demoUrl));
