/** What the tools work with: this copy of the repository, the folder of the user, and both networks. */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { sha256 } from "@noble/hashes/sha2.js";
import { toHex } from "../../kit/src/bytes.ts";
import { Demo } from "../../kit/src/demo.ts";
import type { Deployments } from "../../kit/src/deployments.ts";
import { Engine } from "../../kit/src/engine.ts";
import type { Json } from "../../kit/src/json.ts";
import type { Network } from "../../kit/src/networks.ts";
import { prove, readProof, writeProof, type ProofFile, type Proven } from "../../kit/src/proof-file.ts";
import type { PlainQuestion } from "../../kit/src/questions.ts";
import type { SafeAccounts } from "../../kit/src/safe.ts";
import { LiveStellar } from "../../kit/src/stellar.ts";

export type NetworkName = Network["name"];

/** Both the sources and the compiled file are three folders deep. */
export const repository = fileURLToPath(new URL("../../..", import.meta.url)).replace(/\/$/, "");

const FOLDER = "porthole-proofs";

export class Context {
  readonly demo: Demo;
  readonly engine: Engine;
  /** Where the user works. */
  readonly project: string;
  /** Address of the page on which owners sign. */
  readonly page: string;

  private constructor(demo: Demo, engine: Engine, { CLAUDE_PROJECT_DIR, PORTHOLE_PAGE }: NodeJS.ProcessEnv) {
    this.demo = demo;
    this.engine = engine;
    this.project = resolve(CLAUDE_PROJECT_DIR || ".");
    this.page = PORTHOLE_PAGE || "http://localhost:4104/";
  }

  /** There is no key anywhere, so nothing can be signed or sent. */
  static async open(env: NodeJS.ProcessEnv): Promise<Context> {
    const read = (path: string) => readFile(join(repository, path));
    const engine = await Engine.load(await read("wasm/stellar_host.wasm"));
    if (env.PORTHOLE_RECORDED) {
      const recording = JSON.parse(String(await read("recordings/demo.json"))) as Json;
      return new Context(Demo.recorded(engine, recording), engine, env);
    }
    const deployments = JSON.parse(String(await read("deployments.json"))) as Deployments;
    return new Context(Demo.on(new LiveStellar(deployments), deployments), engine, env);
  }

  /** What the user has to know if nothing here is live. */
  get recorded(): string | null {
    const at = this.demo.recordedAt;
    return at && `Recorded, not live: both networks as they were on ${at.toISOString()}.`;
  }

  accounts(network: NetworkName): SafeAccounts {
    return network === "mainnet" ? this.demo.mainnetAccounts : this.demo.accounts;
  }

  prove(question: PlainQuestion): Promise<Proven> {
    return prove(this.demo.portholes[question.network], this.engine, this.demo.deployments, question);
  }

  /** Writes a proof next to the user's work, but not into their repository. Null if that is not allowed. */
  async save(proven: Proven): Promise<string | null> {
    const folder = join(this.project, FOLDER);
    const id = toHex(sha256(new TextEncoder().encode(JSON.stringify(proven.question)))).slice(2, 10);
    const name = proven.fn.signature.slice(0, proven.fn.signature.indexOf("(")).replace(/\W/g, "_").slice(0, 60);
    const path = join(folder, `${name}-${proven.answer.block}-${id}.json`);
    try {
      await mkdir(folder, { recursive: true });
      await writeFile(join(folder, ".gitignore"), "*\n");
      await writeFile(path, writeProof(proven));
      return path;
    } catch (error) {
      console.error(`The proof was not saved: ${String(error)}`);
      return null;
    }
  }

  async load(path: string): Promise<ProofFile> {
    return readProof(await readFile(resolve(this.project, path), "utf8"));
  }
}
