/** The porthole. Around the glass is a mark for each of the 512 validators; those who signed shine. */
import type { View } from "./context.ts";

const VALIDATORS = 512;
/** In the units of the drawing, whose glass has a radius of 100. */
const [INNER, OUTER] = [103, 108];

function mark(index: number): string {
  const angle = (index / VALIDATORS) * 2 * Math.PI - Math.PI / 2;
  const [x, y] = [Math.cos(angle), Math.sin(angle)];
  const point = (radius: number) => `${(x * radius).toFixed(2)} ${(y * radius).toFixed(2)}`;
  return `M${point(INNER)}L${point(OUTER)}`;
}

const signedBy = (signers: Uint8Array, index: number) => ((signers[index >> 3]! >> (index & 7)) & 1) === 1;

/** All marks of one kind in one path, because 512 elements would be slow. */
function marks(signers: Uint8Array | null, signed: boolean): string {
  const wanted = (index: number) => (signers ? signedBy(signers, index) : false) === signed;
  return Array.from({ length: VALIDATORS }, (_, index) => (wanted(index) ? mark(index) : "")).join("");
}

export function Stage({ view }: { view: View }) {
  const { scene, cover, busy, headline, detail, signers } = view;
  return (
    <div class="stage" data-scene={scene} data-cover={cover} data-busy={busy}>
      <div class="glass">
        <p class="headline" style={{ "--length": Math.max(6, headline.length) }}>
          {headline}
        </p>
        <p class="detail">{detail}</p>
      </div>
      <div class="cover" aria-hidden={cover === "open"}>
        <p>{cover === "shut" && headline}</p>
      </div>
      <svg class="validators" viewBox="-110 -110 220 220" aria-hidden="true">
        <path class="absent" d={marks(signers, false)} />
        <path class="signed" d={marks(signers, true)} />
        {busy && <path class="sweep" d="M0 -105.5A105.5 105.5 0 0 1 105.5 0" />}
      </svg>
    </div>
  );
}
