import { useMemo, useState } from "preact/hooks";
import { Ask } from "./ask.tsx";
import { CALM, SharedContext, type Shared, type View } from "./context.ts";
import { openLive, openRecorded } from "./demo.ts";
import { Left } from "./left.tsx";
import { Lies } from "./lies.tsx";
import { Pay } from "./pay.tsx";
import { Stage } from "./stage.tsx";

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
  const shared = useMemo<Shared>(
    () => ({
      demo,
      show: (change) => setView((before) => ({ ...before, ...change })),
      settle: () => setView((before) => (before.busy ? { ...before, busy: false, headline: "", detail: "" } : before)),
      useRecording,
    }),
    [demo],
  );

  return (
    <SharedContext.Provider value={shared}>
      <header>
        <a class="name" href="#top">
          Porthole
        </a>
        <p class={demo.recordedAt ? "mode recorded" : "mode live"} role="status">
          {demo.recordedAt
            ? `Recorded on ${demo.recordedAt.toLocaleString("en", { dateStyle: "long", timeStyle: "short" })}`
            : "Live on Stellar's test network"}
          <button type="button" class="quiet" disabled={loading} onClick={demo.recordedAt ? goLive : useRecording}>
            {demo.recordedAt ? "Go live" : loading ? "Opening…" : "Show the recording"}
          </button>
        </p>
      </header>
      <Stage view={view} />
      <main id="top">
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
      </main>
    </SharedContext.Provider>
  );
}
