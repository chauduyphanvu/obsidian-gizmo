import type { Row } from "./data.ts";

/** A field of a form or a kind: its name and its type, a list for a choice. */
export type Field = [string, string | string[]];

export const isText = (type: string | string[]) => type === "text" || type === "textarea";

const WORD_BREAK = /[^\p{L}\p{N}']+/u;

function wordsInto(text: string, out: string[]): void {
  const parts = text.toLowerCase().split(WORD_BREAK);
  for (let i = 0; i < parts.length; i++) {
    if (parts[i].length >= 3) out.push(parts[i]);
  }
}

function wordsOf(text: string): string[] {
  const out: string[] = [];
  wordsInto(text, out);
  return out;
}

/** Pre-indexed guesser built once over `rows` so per-keystroke / per-import guessing is O(|typed words|). */
export interface Guesser {
  guess(field: Field, given: Row): { value: string; from: string } | undefined;
}

/**
 * Builds an inverted word index from `rows` (oldest to newest) for every choice field in `fields`.
 * For any choice field and typed row, picking the word in `typed` with the strictly largest row
 * index yields the exact same `{ value, from }` as scanning `rows` newest-first.
 */
export function buildGuesser(rows: readonly Row[], fields: readonly Field[]): Guesser {
  const texts: string[] = [];
  const choiceFields: { name: string; valid: Map<string, string>; index: Map<string, { idx: number; value: string }> }[] = [];
  const byName = new Map<string, Map<string, { idx: number; value: string }>>();

  for (let i = 0; i < fields.length; i++) {
    const [name, type] = fields[i];
    if (isText(type)) texts.push(name);
    else if (Array.isArray(type)) {
      const valid = new Map<string, string>();
      for (let j = 0; j < type.length; j++) {
        const s = String(type[j]);
        if (!valid.has(s)) valid.set(s, s);
      }
      const index = new Map<string, { idx: number; value: string }>();
      choiceFields.push({ name, valid, index });
      byName.set(name, index);
    }
  }

  if (texts.length > 0 && choiceFields.length > 0) {
    const rowWords: string[] = [];
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      rowWords.length = 0;
      let extracted = false;
      for (let c = 0; c < choiceFields.length; c++) {
        const cf = choiceFields[c];
        const raw = r[cf.name];
        const val = cf.valid.get(String(raw));
        if (val === undefined) continue;
        if (!extracted) {
          extracted = true;
          for (let t = 0; t < texts.length; t++) {
            const tv = r[texts[t]];
            if (typeof tv === "string" && tv.length >= 3) wordsInto(tv, rowWords);
          }
          if (rowWords.length === 0) break;
        }
        const entry = { idx: i, value: val };
        for (let w = 0; w < rowWords.length; w++) cf.index.set(rowWords[w], entry);
      }
    }
  }

  return {
    guess([name, type]: Field, given: Row): { value: string; from: string } | undefined {
      if (!Array.isArray(type) || texts.length === 0) return undefined;
      const index = byName.get(name);
      if (!index || index.size === 0) return undefined;
      let bestIdx = -1;
      let bestVal = "";
      let bestWord = "";
      for (let t = 0; t < texts.length; t++) {
        const tv = given[texts[t]];
        if (typeof tv !== "string" || tv.length < 3) continue;
        const parts = tv.toLowerCase().split(WORD_BREAK);
        for (let p = 0; p < parts.length; p++) {
          const w = parts[p];
          if (w.length < 3) continue;
          const entry = index.get(w);
          if (entry && entry.idx > bestIdx) {
            bestIdx = entry.idx;
            bestVal = entry.value;
            bestWord = w;
          }
        }
      }
      return bestIdx >= 0 ? { value: bestVal, from: bestWord } : undefined;
    },
  };
}

/**
 * A choice not given, guessed from a list's rows, newest first: the choice of the latest row whose
 * text shares a word of 3 letters or more with the text `given` holds, with that word in lower
 * case. Only ever one of the field's choices.
 */
export function guess(rows: readonly Row[], fields: readonly Field[], [name, type]: Field, given: Row): { value: string; from: string } | undefined {
  if (!Array.isArray(type)) return undefined;
  const texts: string[] = [];
  for (let i = 0; i < fields.length; i++) if (isText(fields[i][1])) texts.push(fields[i][0]);
  const typed: string[] = [];
  for (let i = 0; i < texts.length; i++) {
    const v = given[texts[i]];
    if (typeof v === "string" && v.length >= 3) wordsInto(v, typed);
  }
  if (!typed.length) return undefined;
  const valid = new Set<string>();
  for (let i = 0; i < type.length; i++) valid.add(String(type[i]));
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    const raw = String(row[name]);
    if (!valid.has(raw)) continue;
    // Fast substring pre-filter avoids regex splitting and Set allocation on non-matching rows.
    let maybe = false;
    for (let t = 0; t < texts.length; t++) {
      const v = row[texts[t]];
      if (typeof v !== "string" || v.length < 3) continue;
      const lower = v.toLowerCase();
      for (let k = 0; k < typed.length; k++) {
        if (lower.includes(typed[k])) { maybe = true; break; }
      }
      if (maybe) break;
    }
    if (!maybe) continue;
    let theirs: Set<string> | undefined;
    for (let t = 0; t < texts.length; t++) {
      const v = row[texts[t]];
      if (typeof v === "string" && v.length >= 3) {
        const ws = wordsOf(v);
        if (ws.length) {
          theirs ??= new Set();
          for (let k = 0; k < ws.length; k++) theirs.add(ws[k]);
        }
      }
    }
    if (!theirs) continue;
    for (let k = 0; k < typed.length; k++) {
      if (theirs.has(typed[k])) return { value: raw, from: typed[k] };
    }
  }
  return undefined;
}

/** A word guess found, as `given`'s text writes it: `STREAMFLIX` where it was guessed from `streamflix`. */
export function asWritten(fields: readonly Field[], given: Row, word: string): string {
  for (let i = 0; i < fields.length; i++) {
    const [n, t] = fields[i];
    const text = given[n];
    if (isText(t) && typeof text === "string") {
      const parts = text.split(WORD_BREAK);
      for (let j = 0; j < parts.length; j++) {
        if (parts[j].toLowerCase() === word) return parts[j];
      }
    }
  }
  return word;
}
