/** What all parts of the page share. */
import { createContext } from "preact";
import { useContext, useState } from "preact/hooks";
import type { Demo } from "../../packages/kit/src/demo.ts";

/** What can be seen through the porthole. */
export interface View {
  scene: "sea" | "harbour";
  /** While the contract refuses, the cover is down. */
  cover: "open" | "shut";
  busy: boolean;
  headline: string;
  detail: string;
  /** Which of the 512 validators signed the block, or how many if that is all we know. */
  signers: Uint8Array | number | null;
}

export const CALM: View = { scene: "sea", cover: "open", busy: false, headline: "", detail: "", signers: null };

export interface Shared {
  demo: Demo;
  show(view: Partial<View>): void;
  /** Ends what the porthole was busy with. */
  settle(): void;
  /** Continues without a network. */
  useRecording(): void;
}

export const SharedContext = createContext<Shared | null>(null);

export function useShared(): Shared {
  const shared = useContext(SharedContext);
  if (!shared) throw new Error("this part belongs inside the page");
  return shared;
}

export interface Task {
  busy: boolean;
  trouble: Error | null;
  run(work: () => Promise<void>): Promise<void>;
}

/** Runs one thing at a time and keeps what went wrong. */
export function useTask(): Task {
  const [busy, setBusy] = useState(false);
  const [trouble, setTrouble] = useState<Error | null>(null);
  const { settle } = useShared();
  const run = async (work: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setTrouble(null);
    try {
      await work();
    } catch (error) {
      setTrouble(error instanceof Error ? error : new Error(String(error)));
      settle();
    } finally {
      setBusy(false);
    }
  };
  return { busy, trouble, run };
}
