import type { Row } from "./data.ts";

/** A field of a form or a kind: its name and its type, a list for a choice. */
export type Field = [string, string | string[]];

export const isText = (type: string | string[]) => type === "text" || type === "textarea";

const WORD_BREAK = /[^\p{L}\p{N}']+/u;

const wordsOf = (text: string) => text.toLowerCase().split(WORD_BREAK).filter((w) => w.length >= 3);

/**
 * A choice not given, guessed from a list's rows, newest first: the choice of the latest row whose
 * text shares a word of 3 letters or more with the text `given` holds, with that word in lower
 * case. Only ever one of the field's choices.
 */
export function guess(rows: readonly Row[], fields: readonly Field[], [name, type]: Field, given: Row): { value: string; from: string } | undefined {
  if (!Array.isArray(type)) return undefined;
  const texts = fields.filter(([, t]) => isText(t)).map(([n]) => n);
  const typed = texts.flatMap((n) => (typeof given[n] === "string" ? wordsOf(given[n]) : []));
  if (!typed.length) return undefined;
  for (let i = rows.length - 1; i >= 0; i--) {
    const choice = type.find((o) => String(o) === String(rows[i][name]));
    if (choice === undefined) continue;
    const theirs = new Set(texts.flatMap((n) => (typeof rows[i][n] === "string" ? wordsOf(rows[i][n] as string) : [])));
    const word = typed.find((w) => theirs.has(w));
    if (word) return { value: String(choice), from: word };
  }
  return undefined;
}

/** A word guess found, as `given`'s text writes it: `STREAMFLIX` where it was guessed from `streamflix`. */
export function asWritten(fields: readonly Field[], given: Row, word: string): string {
  for (const [n, t] of fields) {
    const text = given[n];
    const found = isText(t) && typeof text === "string" ? text.split(WORD_BREAK).find((w) => w.toLowerCase() === word) : undefined;
    if (found) return found;
  }
  return word;
}
