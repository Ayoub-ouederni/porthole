/** What a tool gives back: a text for the model and the same as data for programs. */
import { Refusal } from "../../kit/src/errors.ts";

export interface Result {
  [key: string]: unknown;
  content: { type: "text"; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

/** Claude Code takes 25,000 tokens. Addresses and numbers need about one for two letters. */
const LONGEST_ANSWER = 12_000;

type Lines = (string | null | undefined | false)[];

/**
 * Some programs show the model only the data, others only the text. `notes` are sentences that
 * belong into both.
 */
export function result(lines: Lines, notes: Lines, data: Record<string, unknown>, more: string[] = []): Result {
  const said = notes.filter(Boolean);
  const text = [...lines.filter(Boolean), ...said, ...more].join("\n");
  return { content: [{ type: "text", text }], structuredContent: { ...data, notes: said } };
}

/** A failed check is never followed by an answer from somewhere else. */
export function failed(error: unknown): Result {
  const message = error instanceof Error ? error.message : String(error);
  const lines =
    error instanceof Refusal
      ? [`Refused: ${error.name}. ${message}`, HINTS[error.name]]
      : [`Failed, without an answer: ${message}`];
  return { content: [{ type: "text", text: [...lines, NOTHING_ELSE].filter(Boolean).join("\n") }], isError: true };
}

const NOTHING_ELSE = "Tell the user this. Do not replace it by an answer that was not proven.";

/** What to do about some refusals. */
const HINTS: Record<string, string> = {
  LightClientBehind: "In a copy of Porthole's repository, `npm run demo` sends them with a new test account.",
  AccountNotOpen: "The user can open it on the page, under \"Bring your own Safe\". The account can be paid before.",
  UnsupportedInstruction: "Porthole refuses what it cannot prove. Another function of the contract may work.",
  StateTooOld: "Ask again: Ethereum's servers were slow to name a new final block.",
};

/** A long answer is cut here, and whole in the proof. */
export const short = (text: string, longest = LONGEST_ANSWER): string =>
  text.length <= longest ? text : `${text.slice(0, longest)}… (${text.length - longest} letters more)`;

/** The same for several values, which share the room. */
export function shortAll(texts: string[]): string[] {
  let room = LONGEST_ANSWER;
  return texts.map((text) => {
    const cut = short(text, room);
    room = Math.max(0, room - text.length);
    return cut;
  });
}
