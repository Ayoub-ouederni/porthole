/**
 * Requests to public endpoints, until one gives an answer that passes `check`. Everything fetched
 * is verified by the contract, so any endpoint will do; the checks here only move on early from an
 * endpoint that answers wrong.
 */

const TIMEOUT_MS = 20_000;
/** An endpoint that takes longer than this gets competition from the next one. */
const PATIENCE_MS = 600;

async function requestJson(url: string, init?: RequestInit): Promise<unknown> {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!response.ok) throw new Error(`${new URL(url).host} answered ${response.status}`);
  return response.json();
}

/**
 * The first answer. The next endpoint is asked as soon as one fails, and also when one is slow:
 * public endpoints answer the same question in 50 ms or in 8 seconds.
 */
export function firstAnswer<T>(urls: string[], attempt: (url: string) => Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const failures: string[] = [];
    let asked = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const askNext = () => {
      clearTimeout(timer);
      const url = urls[asked++];
      if (url === undefined) return;
      if (asked < urls.length) timer = setTimeout(askNext, PATIENCE_MS);
      attempt(url).then(
        (answer) => {
          clearTimeout(timer);
          asked = urls.length;
          resolve(answer);
        },
        (error: unknown) => {
          failures.push(`${new URL(url).host}: ${error instanceof Error ? error.message : String(error)}`);
          if (failures.length < urls.length) askNext();
          else reject(new Error(`no endpoint gave a usable answer:\n  ${failures.join("\n  ")}`));
        },
      );
    };
    askNext();
  });
}

/** GET `path` from the first beacon API that answers and whose answer passes `check`. */
export function beaconGet<T>(apis: string[], path: string, check: (answer: T) => void = () => {}): Promise<T> {
  return firstAnswer(apis, async (base) => {
    const answer = (await requestJson(base + path)) as T;
    check(answer);
    return answer;
  });
}

export interface RpcError {
  code: number;
  message: string;
  data?: string;
}

/** One JSON-RPC request. Whether an error is an answer is for the caller to say. */
export async function rpcRequest<T>(
  url: string,
  method: string,
  params: unknown[],
): Promise<{ result: T } | { error: RpcError }> {
  const answer = (await requestJson(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  })) as { result?: T | null; error?: RpcError };
  if (answer.error) return { error: answer.error };
  if (answer.result == null) throw new Error(`${method} returned nothing`);
  return { result: answer.result };
}

/** The result of the first execution node that has one and whose result passes `check`. */
export function rpcCall<T>(
  rpcs: string[],
  method: string,
  params: unknown[],
  check: (result: T) => void = () => {},
): Promise<T> {
  return firstAnswer(rpcs, async (url) => {
    const answer = await rpcRequest<T>(url, method, params);
    if ("error" in answer) throw new Error(answer.error.message);
    check(answer.result);
    return answer.result;
  });
}
