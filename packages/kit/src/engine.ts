/**
 * Stellar's own contract host, compiled to WebAssembly from the code validators run.
 * Replays a call against recorded ledger entries, in Node or a browser, with no network.
 */

export interface EngineLedger {
  protocol: number;
  sequence: number;
  /** Unix time in seconds. */
  timestamp: number;
  /** SHA-256 of the network passphrase, hex. */
  networkId: string;
  baseReserve: number;
  minTemporaryTtl: number;
  minPersistentTtl: number;
  maxTtl: number;
}

export interface EngineRequest {
  ledger: EngineLedger;
  maxInstructions: number;
  maxMemory: number;
  /** The network's cost settings, `ConfigSettingEntry` XDR in base64. */
  cpuCosts: string;
  memoryCosts: string;
  /** `LedgerEntry` XDR in base64, and the ledger until which the entry lives. */
  entries: [string, number | null][];
  /** `HostFunction` XDR. */
  hostFunction: string;
  /** `AccountId` XDR. */
  source: string;
  /** Signed `SorobanAuthorizationEntry` XDR. Leave it out to learn what has to be signed. */
  auth?: string[];
}

export interface EngineResponse {
  /** `ScVal` XDR. */
  result: string | null;
  error: string | null;
  events: string[];
  auth: string[];
  changes: { key: string; entry: string | null; readOnly: boolean; liveUntil: number | null }[];
  footprint: string[];
  instructions: number;
  memory: number;
}

interface Exports {
  memory: WebAssembly.Memory;
  allocate(length: number): number;
  simulate(pointer: number, length: number): number;
  release(pointer: number, length: number): void;
}

export class Engine {
  readonly #module: WebAssembly.Module;

  constructor(module: WebAssembly.Module) {
    this.#module = module;
  }

  static async load(bytes: BufferSource): Promise<Engine> {
    return new Engine(await WebAssembly.compile(bytes));
  }

  /** Every call gets a fresh instance, so a trap in one cannot affect the next. */
  invoke(request: EngineRequest): EngineResponse {
    const wasm = this.#instantiate();
    const input = new TextEncoder().encode(JSON.stringify(request));
    const pointer = wasm.allocate(input.length);
    new Uint8Array(wasm.memory.buffer, pointer, input.length).set(input);
    const output = wasm.simulate(pointer, input.length);
    const length = new DataView(wasm.memory.buffer).getUint32(output, true);
    const text = new TextDecoder().decode(new Uint8Array(wasm.memory.buffer, output + 4, length));
    return JSON.parse(text) as EngineResponse;
  }

  /** The host's only imports would fetch randomness, which a recorded call never asks for. */
  #instantiate(): Exports {
    const imports: Record<string, Record<string, () => never>> = {};
    for (const { module, name } of WebAssembly.Module.imports(this.#module)) {
      (imports[module] ??= {})[name] = () => {
        throw new Error(`the engine called ${name}, which is not available offline`);
      };
    }
    return new WebAssembly.Instance(this.#module, imports).exports as unknown as Exports;
  }
}
