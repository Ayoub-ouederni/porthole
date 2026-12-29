/**
 * The porthole. The answer stands in its glass, the cover falls when the contract refuses, and
 * below it a lamp for each of the 512 validators shows who signed.
 */
import { useEffect, useRef } from "preact/hooks";
import fallUrl from "./art/fall.mp4";
import harbourUrl from "./art/harbour.mp4";
import harbourStill from "./art/harbour.webp";
import riseUrl from "./art/rise.mp4";
import seaUrl from "./art/sea.mp4";
import shutStill from "./art/shut.webp";
import wall from "./art/wall.webp";
import type { View } from "./context.ts";

export function Stage({ view }: { view: View }) {
  const { scene, cover, busy, headline, detail, signers } = view;
  // `StateTooOld` is painted on the cover as words, `GS026` as it is.
  const words = /[a-z]/.test(headline) ? headline.replace(/(?<=[a-z])(?=[A-Z])/g, " ").toLowerCase() : headline;
  const longest = Math.max(...words.split(" ").map((word) => word.length));
  return (
    <div class="stage">
      <div class="picture" data-scene={scene} data-cover={cover} style={{ backgroundImage: `url(${wall})` }}>
        <video class="outside sea" src={seaUrl} autoplay loop muted playsInline />
        <video class="outside harbour" src={harbourUrl} poster={harbourStill} autoplay loop muted playsInline />
        <div class="glass" role="status">
          {cover === "open" && (
            <>
              <p class="headline" style={{ "--length": Math.max(7, headline.length) }}>
                {headline}
              </p>
              <p class="detail">{detail}</p>
            </>
          )}
        </div>
        <Cover shut={cover === "shut"} />
        <div class="painted">
          {cover === "shut" && (
            <>
              <small>Refused</small>
              <p style={{ "--length": longest }}>{words}</p>
            </>
          )}
        </div>
        <Lamps signers={signers} busy={busy} />
      </div>
    </div>
  );
}

/** Two short films: the cover falls, or goes up again. Then the last picture stays. */
function Cover({ shut }: { shut: boolean }) {
  const fall = useRef<HTMLVideoElement>(null);
  const rise = useRef<HTMLVideoElement>(null);
  const before = useRef(shut);
  useEffect(() => {
    if (before.current === shut) return;
    const move = () => {
      before.current = shut;
      const [now, other] = shut ? [fall.current!, rise.current!] : [rise.current!, fall.current!];
      now.currentTime = 0;
      now.hidden = false;
      // Until the first picture of this film is there, the last one of the other stays.
      const start = () => (other.hidden = true);
      now.play().then(start, start);
    };
    // If the next refusal comes at once, the cover need not move.
    const timer = setTimeout(move, shut ? 0 : 300);
    return () => clearTimeout(timer);
  }, [shut]);
  return (
    <>
      <video ref={fall} class="cover" src={fallUrl} hidden muted playsInline preload="auto" />
      <video
        ref={rise}
        class="cover"
        src={riseUrl}
        hidden
        muted
        playsInline
        preload="auto"
        onEnded={({ currentTarget }) => (currentTarget.hidden = true)}
      />
      <img class="cover still" src={shutStill} alt="" />
    </>
  );
}

const [COLUMNS, ROWS] = [64, 8];
const lamp = (index: number) =>
  `M${(index % COLUMNS) + 0.16} ${Math.floor(index / COLUMNS) + 0.5}a.34 .34 0 1 0 .68 0a.34 .34 0 1 0-.68 0`;
const everyone = Array.from({ length: COLUMNS * ROWS }, (_, index) => index);
const hasSigned = (signers: Uint8Array, index: number) => ((signers[index >> 3]! >> (index & 7)) & 1) === 1;

function Lamps({ signers, busy }: Pick<View, "signers" | "busy">) {
  // One path for each kind, because 512 elements would be slow.
  const signed = (index: number) =>
    signers instanceof Uint8Array ? hasSigned(signers, index) : signers !== null && index < signers;
  const lit = everyone.filter(signed);
  return (
    <figure class="lamps" data-busy={busy}>
      <svg viewBox={`0 0 ${COLUMNS} ${ROWS}`} aria-hidden="true">
        <path class="dark" d={everyone.map(lamp).join("")} />
        <path class="lit" d={lit.map(lamp).join("")} />
        {busy && <path class="search" d={everyone.map(lamp).join("")} />}
      </svg>
      <figcaption>
        {signers !== null ? `${lit.length} of 512 validators signed this block` : "A lamp for each of the 512 validators"}
      </figcaption>
    </figure>
  );
}
