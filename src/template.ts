import { getPath } from "./data.ts";
import { rowFormula } from "./formula.ts";
import { isPlainObject } from "./keys.ts";

/**
 * `$name` values. A name is replaced only where it is declared: an app's `inputs`, or a component's
 * `params`. Anything else that looks like one (`$filter` in an OData URL, `$5`) stays as typed.
 * Input references are kept as objects, never as `$` text, so substituted text is never scanned
 * again and a component's own `$words` can't pick up an app's inputs.
 * `$name.path.to.field` reads inside a value; only a `.` followed by a letter, digit or `_` continues
 * the path, so `$symbol.` at the end of a sentence is the name and a full stop.
 */
const TOKEN = /\$([A-Za-z_][A-Za-z0-9_]*)((?:\.[A-Za-z0-9_]+)*)/g;
export const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/**
 * `$this.<property>`: the note an app sits in (an embed's or lens's note; an app note opened on
 * its own is its own). Declared in every app and component, filled at run time like a selection.
 */
export const THIS = "this";

export type InputValue = string | number | boolean;

export class InputRef {
  input: string;
  /** The dotted path read inside the value (`properties.mag`); empty for the whole value. */
  path: string;
  constructor(name: string, path = "") {
    this.input = name;
    this.path = path;
  }
}

/** How a reference is written, for messages: `$quake.properties.mag`. */
export function refText(ref: InputRef): string {
  return `$${ref.input}${ref.path ? `.${ref.path}` : ""}`;
}

/**
 * What a reference reads: the whole value, or the path inside it, followed through rows, sets of
 * keys and lists. Where the path goes on past text, a number or true/false, the rest is text as
 * typed: `$period.geojson` is the period and ".geojson", and `$q.id.json` is q's id and ".json".
 * A key missing on the way leaves the whole reference empty. The rest holds only letters, digits,
 * `_` and dots, which percent-encoding leaves alone, so in a source only the value is encoded.
 */
export function readRef(value: unknown, path: string): unknown {
  if (!path) return value;
  const parts = path.split(".");
  let cur = value;
  let pos = 0;
  for (let i = 0; i < parts.length; i++) {
    if (typeof cur === "string" || typeof cur === "number" || typeof cur === "boolean") return `${cur}.${path.slice(pos)}`;
    if (cur === null || typeof cur !== "object" || cur instanceof Date) return undefined;
    // A key that itself holds dots wins, as it does in getPath.
    const rest = pos === 0 ? path : path.slice(pos);
    if (!Array.isArray(cur) && Object.hasOwn(cur, rest)) return (cur as Record<string, unknown>)[rest];
    cur = getPath(cur, parts[i]);
    pos += parts[i].length + 1;
  }
  return cur;
}

/** Text with input references inside; inside a URL the values are percent-encoded. */
export class InputText {
  parts: (string | InputRef)[];
  encode: boolean;
  constructor(parts: (string | InputRef)[], encode: boolean) {
    this.parts = parts;
    this.encode = encode;
  }
}

interface NameLookup {
  has(name: string): boolean;
  readonly size: number;
}

const EMPTY_NAMES: ReadonlySet<string> = new Set();

/** Declared names used in a value: its text, its list items and its map values (never map keys). */
export function namesIn(value: unknown, names: NameLookup, out = new Set<string>()): Set<string> {
  if (typeof value === "string") {
    if (names.size > 0 && value.includes("$")) {
      for (const m of value.matchAll(TOKEN)) if (names.has(m[1])) out.add(m[1]);
    }
  } else if (value instanceof InputRef) {
    out.add(value.input);
  } else if (value instanceof InputText) {
    for (let i = 0; i < value.parts.length; i++) {
      const p = value.parts[i];
      if (p instanceof InputRef) out.add(p.input);
    }
  } else if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) namesIn(value[i], names, out);
  } else if (isPlainObject(value) && !(value instanceof Date)) {
    for (const k in value) if (Object.hasOwn(value, k)) namesIn(value[k], names, out);
  }
  return out;
}

function split(text: string, names: NameLookup): (string | InputRef)[] {
  if (names.size === 0 || !text.includes("$")) return text ? [text] : [];
  const parts: (string | InputRef)[] = [];
  let at = 0;
  for (const m of text.matchAll(TOKEN)) {
    if (!names.has(m[1])) continue;
    if (m.index > at) parts.push(text.slice(at, m.index));
    parts.push(new InputRef(m[1], m[2].slice(1)));
    at = m.index + m[0].length;
  }
  if (at < text.length) parts.push(text.slice(at));
  return parts;
}

/**
 * Formulas keep their text: a `$name` in one is a value the formula reads (bound by expansion as
 * the panel's `vars`, or a `row:` formula's `rowVars`), never text spliced into it.
 */
function formulas(key: string, k: string): boolean {
  return key === "" && k === "compute";
}

const rowFormulaText = (key: string, value: string) => key === "row" && rowFormula(value) !== undefined;

/** Replaces declared input names with references; `key` is the panel key the value belongs to. */
export function parseInputs(value: unknown, names: ReadonlySet<string>, key = ""): unknown {
  if (names.size === 0) return value;
  if (typeof value === "string") {
    if (!value.includes("$") || rowFormulaText(key, value)) return value;
    const parts = split(value, names);
    if (parts.length === 1 && parts[0] instanceof InputRef) return parts[0];
    return parts.some((p) => p instanceof InputRef) ? new InputText(parts, key === "source") : value;
  }
  if (Array.isArray(value)) return value.map((v) => parseInputs(v, names, key));
  if (isPlainObject(value) && !(value instanceof Date)) {
    const out: Record<string, unknown> = {};
    for (const k in value) {
      if (Object.hasOwn(value, k)) out[k] = formulas(key, k) ? value[k] : parseInputs(value[k], names, key || k);
    }
    return out;
  }
  return value;
}

/**
 * Why a value filled in at run time can't be used, or undefined. Typed text, a selected row, a
 * note's properties or a link's parameters may come from anyone: a secret placeholder or a line
 * break in one would reach a URL or a header, so the panel shows this instead of loading. Where the
 * value becomes text (`inText`), a row or a list has to be narrowed to one field first.
 */
export function valueProblem(ref: InputRef, value: unknown, inText: boolean): string | undefined {
  if (unsafeValue(value)) return `${refText(ref)} can't hold a secret or a line break`;
  if (inText && value !== null && typeof value === "object" && !(value instanceof Date)) return `say which field: ${refText(ref)}.id`;
  return undefined;
}

/**
 * Fills references with what `read` gives for each, adding to `problems` what valueProblem finds;
 * a caller with problems must not use the result. Nothing is scanned again, so a value can't add
 * references.
 */
export function resolveWith(value: unknown, read: (ref: InputRef) => unknown, problems: string[]): unknown {
  const fill = (ref: InputRef, inText: boolean) => {
    const v = read(ref);
    const problem = valueProblem(ref, v, inText);
    if (problem && !problems.includes(problem)) problems.push(problem);
    return v;
  };
  const walk = (v: unknown): unknown => {
    if (v instanceof InputRef) return fill(v, false);
    if (v instanceof InputText) {
      return v.parts.map((p) => {
        if (!(p instanceof InputRef)) return p;
        const text = asText(fill(p, true)) ?? "";
        return v.encode ? encodeURIComponent(text) : text;
      }).join("");
    }
    if (Array.isArray(v)) return v.map(walk);
    if (isPlainObject(v) && !(v instanceof Date)) {
      const out: Record<string, unknown> = {};
      for (const k in v) if (Object.hasOwn(v, k)) out[k] = walk(v[k]);
      return out;
    }
    return v;
  };
  return walk(value);
}

/** Fills references with the values of the names they read (see resolveWith). */
export function resolveInputs(value: unknown, values: Readonly<Record<string, unknown>>, problems: string[] = []): unknown {
  return resolveWith(value, (ref) => readRef(values[ref.input], ref.path), problems);
}

/** Keys a `$name` can never fill: they decide how an app is laid out and what it reads and writes. */
const FIXED = [
  "view", "tab", "span", "from", "append", "store",
  "select", "shortcut", "alias", "pin", "template", "edit", "cells", "layout", "stack", "compare", "then",
];

/** Keys a component param typed literally may fill: they say what an app reads and writes, which its prompt then names. */
const KIT_KEYS = ["from", "save", "append", "template", "tab", "alias"];

/**
 * A component's params as a kit sees them. A param is literal when its value came from the
 * component's default or a `with` entry holding no reference at all (no input, selection, `$this`,
 * or param that isn't literal itself): text typed in a note, known before anything runs. Those may
 * go in `from`, `save`, `append`, `template`, `tab` and anywhere in `source` (a URL's host too); a
 * param that carries a run-time value may not, and `carried` is told so. No param may name a secret
 * or go in `view`.
 */
export interface Kit {
  literal: ReadonlyMap<string, unknown>;
  carried(name: string, key: string): void;
}

/** A source with its literal params filled in as text, for checking only; the others stay `$name`. */
function withLiterals(text: string, literal: ReadonlyMap<string, unknown>): string {
  return text.replace(TOKEN, (m, name: string, path: string) => (literal.has(name) ? asText(readRef(literal.get(name), path.slice(1))) ?? "" : m));
}

/** A URL whose host is typed out before any `$name`. */
const HOST_TYPED = /^https:\/\/[^/?#$]+[/?#]/;

/**
 * Where a declared name may not go, so that what an app may touch (hosts, secrets, notes read and
 * written) is settled from the keys before anything runs. `kind` says which names these are:
 * params may name a list as a whole `source` or `save`; inputs may not. With `kit`, params are
 * read as a kit reads them (see Kit), and a param carrying a run-time value where only a literal
 * one may go is told to `kit.carried`, not returned.
 */
export function refusedPlaces(raw: Record<string, unknown>, names: ReadonlySet<string>, kind: "input" | "param", kit?: Kit): string[] {
  const errors: string[] = [];
  for (const [key, value] of Object.entries(raw)) {
    const used = [...namesIn(value, names)];
    if (used.length === 0) continue;
    const first = `$${used[0]}`;
    const whole = typeof value === "string" && value === first;
    const carried = kit ? used.filter((n) => !kit.literal.has(n)) : [];
    if (kit && KIT_KEYS.includes(key)) {
      if (carried.length) kit.carried(carried[0], key);
    } else if (kit && key === "source") {
      const text = typeof value === "string" ? value : "";
      const shown = withLiterals(text, kit.literal);
      if (/\{secret:[^}]*\$/.test(text)) errors.push(`${first} can't name a secret`);
      // A run-time value may fill a URL's path or query, percent-encoded; nothing else of a source.
      else if (carried.length && !(/^https?:\/\//i.test(shown) && HOST_TYPED.test(shown.slice(0, shown.indexOf("$"))))) kit.carried(carried[0], key);
    } else if (FIXED.includes(key)) {
      errors.push(`${first} can't be used in "${key}"`);
    } else if (key === "source" && typeof value === "string" && /^https?:\/\//i.test(value)) {
      if (!HOST_TYPED.test(value.slice(0, value.indexOf("$")))) errors.push(`${first} can't be part of a URL's host`);
      else if (/\{secret:[^}]*\$/.test(value)) errors.push(`${first} can't name a secret`);
    } else if (key === "source" || key === "save") {
      if (kind === "input") errors.push(`${first} can't choose ${key === "save" ? "where data is saved" : "the source"}; use it in a URL's path or query, or in where`);
      else if (!whole) errors.push(`${first} can only be the whole ${key}, naming a list`);
    } else if ((key === "headers" || key === "body") && JSON.stringify(value).match(/\{secret:[^}]*\$/)) {
      errors.push(`${first} can't name a secret`);
    } else if (key === "body" && typeof value === "string" && !wholeRef(value, names)) {
      // Spliced into text, a value could close a quote or a field; in a map it is filled as a value, escaped.
      const [ref, name, path] = [...value.matchAll(TOKEN)].find((m) => names.has(m[1]))!;
      errors.push(`write body as a map to use ${ref} in it, e.g. body: {${path ? path.split(".").pop() : name}: ${ref}}`);
    }
  }
  return errors;
}

/** The ids of the `{secret:id}` placeholders in a text, as the data layer fills them. */
export function secretIds(text: string): string[] {
  return [...text.matchAll(/\{secret:([a-z0-9-]+)\}/g)].map((m) => m[1]);
}

/** Every text in a filled value: the value itself, or each text at any depth of a list or map (never its keys). */
export function stringsIn(v: unknown): string[] {
  if (typeof v === "string") return [v];
  if (Array.isArray(v)) return v.flatMap(stringsIn);
  if (v !== null && typeof v === "object") return Object.values(v).flatMap(stringsIn);
  return [];
}

/** The first reference in a parsed value, in the order it is written. */
export function firstRef(v: unknown): InputRef | undefined {
  if (v instanceof InputRef) return v;
  const parts = v instanceof InputText ? v.parts : Array.isArray(v) ? v : isPlainObject(v) && !(v instanceof Date) ? Object.values(v) : [];
  for (const p of parts) {
    const ref = firstRef(p);
    if (ref) return ref;
  }
  return undefined;
}

/** Text that is one declared `$name` (with a path or not) and nothing else: the whole value, not text around it. */
function wholeRef(text: string, names: ReadonlySet<string>): boolean {
  const parts = split(text, names);
  return parts.length === 1 && parts[0] instanceof InputRef;
}

/** A value a param or input option may hold: no secrets and no line breaks, since headers take it raw. */
export function unsafeValue(v: unknown): boolean {
  if (typeof v === "string") return v.includes("{secret:") || v.includes("\n") || v.includes("\r");
  if (v === null || typeof v !== "object") return false;
  const text = JSON.stringify(v) ?? "";
  return text.includes("{secret:") || text.includes("\n") || text.includes("\r");
}

/** One substitution, insertion, deletion or swap of neighbours apart. */
function oneEditApart(a: string, b: string): boolean {
  if (a === b || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  if (a.length !== b.length) return a.length > b.length ? a.slice(i + 1) === b.slice(i) : a.slice(i) === b.slice(i + 1);
  if (a.slice(i + 1) === b.slice(i + 1)) return true;
  return a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2);
}

/** The first of `names` one typo away from `word` (see oneEditApart), if any. */
export function nearMiss(word: string, names: Iterable<string>): string | undefined {
  for (const n of names) if (oneEditApart(word, n)) return n;
  return undefined;
}

/** ` (did you mean label?)` after a word one typo away from one of `names`; nothing otherwise. */
export function didYouMean(word: string, names: Iterable<string>): string {
  const close = nearMiss(word, names);
  return close === undefined ? "" : ` (did you mean ${close}?)`;
}

/** `$words` one typo away from a declared name, e.g. `$sybmol` beside `symbol`. */
export function nearMisses(raw: unknown, names: ReadonlySet<string>, kind: "input" | "param"): string[] {
  const words = new Set<string>();
  // A formula's names are checked where its vars are bound.
  const walk = (v: unknown, key: string) => {
    if (typeof v === "string") {
      if (v.includes("$") && !rowFormulaText(key, v)) for (const m of v.matchAll(TOKEN)) words.add(m[1]);
    } else if (Array.isArray(v)) {
      for (let i = 0; i < v.length; i++) walk(v[i], key);
    } else if (isPlainObject(v) && !(v instanceof Date)) {
      for (const k in v) if (Object.hasOwn(v, k) && k !== "compute") walk(v[k], key || k);
    }
  };
  walk(raw, "");
  const out: string[] = [];
  for (const w of words) {
    if (names.has(w)) continue;
    const close = nearMiss(w, names);
    if (close) out.push(`"$${w}" isn't ${kind === "input" ? "an input" : "a param"} (did you mean $${close}?)`);
  }
  return out;
}

export interface InputDef {
  name: string;
  /** A dropdown of choices (starting at the first), a date bar (starting today), or a search box (starting empty). */
  kind: "choice" | "date" | "text";
  options: InputValue[];
}

export function readInputs(value: unknown, errors: string[]): InputDef[] {
  if (value === undefined || value === null) return [];
  if (!isPlainObject(value)) {
    errors.push("inputs must be named, e.g. inputs: {symbol: [SPY, QQQ]}");
    return [];
  }
  const defs: InputDef[] = [];
  for (const [name, def] of Object.entries(value)) {
    const scalar = (v: unknown) => ["string", "number", "boolean"].includes(typeof v);
    if (!NAME.test(name)) errors.push(`inputs: "${name}" can only use letters, digits and _`);
    else if (def === "date" || def === "text") defs.push({ name, kind: def, options: [] });
    else if (!Array.isArray(def) || def.length === 0 || !def.every(scalar)) errors.push(`inputs.${name} must be a list of choices or date`);
    else if (def.some(unsafeValue)) errors.push(`inputs.${name}: a choice can't hold a secret or a line break`);
    else defs.push({ name, kind: "choice", options: def as InputValue[] });
  }
  return defs;
}

/** Input references in an already-parsed value (references only, never `$` text). */
export function refsIn(value: unknown): string[] {
  return [...namesIn(value, EMPTY_NAMES)];
}

/** Every reference in an already-parsed value, each with the path it reads (see refsIn). */
export function refsOf(value: unknown, out: InputRef[] = []): InputRef[] {
  if (value instanceof InputRef) out.push(value);
  else if (value instanceof InputText) {
    for (const p of value.parts) if (p instanceof InputRef) out.push(p);
  } else if (Array.isArray(value)) {
    for (const v of value) refsOf(v, out);
  } else if (isPlainObject(value) && !(value instanceof Date)) {
    for (const k in value) if (Object.hasOwn(value, k)) refsOf(value[k], out);
  }
  return out;
}

function asText(v: unknown): string | undefined {
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return undefined;
}

/**
 * A param's value at a dotted path. A reference passed through `with` gets the path added, to be
 * read once its value is known; text with references in it takes the path as text, as a scalar does.
 */
function paramAt(value: unknown, path: string): unknown {
  if (!path) return value;
  if (value instanceof InputRef) return new InputRef(value.input, value.path ? `${value.path}.${path}` : path);
  if (value instanceof InputText) return new InputText([...value.parts, `.${path}`], value.encode);
  return readRef(value, path);
}

/**
 * Fills a component's declared params. A whole `$name` takes the value as given (a number stays a
 * number, a list a list, and an app input passed through `with` stays a reference); inside text it
 * becomes text, percent-encoded inside a typed URL. `$name.path` reads inside a param that holds a
 * set of keys or a list. Inserted values are never scanned again.
 */
export function fillParams(value: unknown, params: ReadonlyMap<string, unknown>, errors: string[], key = ""): unknown {
  if (params.size === 0) return value;
  if (typeof value === "string") {
    if (!value.includes("$") || rowFormulaText(key, value)) return value;
    const parts = split(value, params);
    if (!parts.some((p) => p instanceof InputRef)) return value;
    if (parts.length === 1) {
      const ref = parts[0] as InputRef;
      return paramAt(params.get(ref.input), ref.path);
    }
    const encode = key === "source";
    // A param's text is encoded inside a typed web address; one that starts the source (a folder, a
    // file, a whole address) is the source itself. A run-time value in a source is always encoded.
    const text = (t: string) => (encode && /^https?:\/\//i.test(value) ? encodeURIComponent(t) : t);
    const out: (string | InputRef)[] = [];
    for (const part of parts) {
      if (!(part instanceof InputRef)) {
        out.push(part);
        continue;
      }
      const v = paramAt(params.get(part.input), part.path);
      if (v instanceof InputRef) {
        out.push(v);
      } else if (v instanceof InputText) {
        for (const q of v.parts) out.push(q instanceof InputRef ? q : text(q));
      } else {
        const t = v === undefined || v === null ? "" : asText(v);
        if (t === undefined) {
          errors.push(`${refText(part)} holds a list or a set of keys, so it can only be a whole value`);
          return value;
        }
        out.push(text(t));
      }
    }
    const texts = out.filter((p): p is string => !(p instanceof InputRef));
    if (texts.length === out.length) return texts.join("");
    const merged: (string | InputRef)[] = [];
    for (const p of out) {
      const last = merged[merged.length - 1];
      if (typeof p === "string" && typeof last === "string") merged[merged.length - 1] = last + p;
      else merged.push(p);
    }
    return new InputText(merged, encode);
  }
  if (value instanceof InputRef || value instanceof InputText || value instanceof Date) return value;
  if (Array.isArray(value)) return value.map((v) => fillParams(v, params, errors, key));
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const k in value) {
      if (Object.hasOwn(value, k)) out[k] = formulas(key, k) ? value[k] : fillParams(value[k], params, errors, key || k);
    }
    return out;
  }
  return value;
}
