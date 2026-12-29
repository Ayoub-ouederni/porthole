import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { Ask } from "./ask.tsx";
import { Build } from "./build.tsx";
import { CALM, SharedContext, type Shared, type View } from "./context.ts";
import { openLive, openRecorded } from "./demo.ts";
import { Left } from "./left.tsx";
import { Lies } from "./lies.tsx";
import { OwnSafe } from "./own-safe.tsx";
import { Pay } from "./pay.tsx";
import { Stage } from "./stage.tsx";

/** After this many milliseconds the page offers the recording. */
const PATIENCE = 15_000;

export function App() {
  const [demo, setDemo] = useState(openLive);
  const [view, setView] = useState<View>(CALM);
  const [loading, setLoading] = useState(false);

  const useRecording = async () => {
    setLoading(true);
    try {
      const recorded = await openRecorded();
      setView(CALM);
      setDemo(recorded);
    } finally {
      setLoading(false);
    }
  };
  const goLive = () => {
    setView(CALM);
    setDemo(openLive());
  };
  // What was asked before a switch may still be answered after it. Only the current demo is shown.
  const current = useRef(demo);
  current.current = demo;
  const shared = useMemo<Shared>(() => {
    const change = (next: (before: View) => View) => current.current === demo && setView(next);
    return {
      demo,
      show: (part) => change((before) => ({ ...before, ...part })),
      settle: () => change((before) => (before.busy ? { ...before, busy: false, headline: "", detail: "" } : before)),
      useRecording,
    };
  }, [demo]);

  const [isSlow, setSlow] = useState(false);
  useEffect(() => {
    if (!view.busy || demo.recordedAt) return;
    const timer = setTimeout(() => setSlow(true), PATIENCE);
    return () => {
      clearTimeout(timer);
      setSlow(false);
    };
  }, [view.busy, demo]);

  return (
    <SharedContext.Provider value={shared}>
      <header>
        <a class="name" href="#top">
          Porthole
        </a>
        <p class={demo.recordedAt ? "mode recorded" : "mode live"} role="status">
          <span>
            {demo.recordedAt
              ? `Recorded ${demo.recordedAt.toLocaleString("en", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}`
              : isSlow
                ? "The public servers are slow right now"
                : "Live on Stellar's test network"}
          </span>
          <button type="button" class="quiet" disabled={loading} onClick={demo.recordedAt ? goLive : useRecording}>
            {demo.recordedAt ? "Go live" : loading ? "Opening…" : "Show the recording"}
          </button>
        </p>
      </header>
      <Stage view={view} />
      <main id="top" key={demo.recordedAt ? "recorded" : "live"}>
        <div class="intro">
          <h1>Your Safe on Ethereum can pay on Stellar</h1>
          <p>
            Porthole is a Stellar contract that runs real Ethereum code on state that Ethereum's validators signed. So
            a Stellar account can ask a Safe whether its owners agree. No bridge, no oracle, no second set of keys.
          </p>
        </div>
        <Ask />
        <Lies />
        <Pay />
        <Left />
        <OwnSafe />
        <Build />
      </main>
    </SharedContext.Provider>
  );
}
