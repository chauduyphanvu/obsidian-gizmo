import { compilePath, copyRow, getPath, toNumber, type Row } from "./data.ts";
import { stampDate, stampParts, toTime, wallTime } from "./time.ts";

/**
 * Formulas for `compute`: a small, pure expression language over one row. Text is tokenized,
 * parsed to a tree and compiled to a closure once; running it never throws (a failure is null).
 * `$name` reads a value from `env.vars`; values are never parsed as formula text.
 */

/** What a formula reads besides its row. */
export interface FormulaEnv {
  /** The row before, with its own computed columns; undefined on the first row. */
  prev: Row | undefined;
  /** The values `$name` reads: app inputs, component params. */
  vars: Readonly<Record<string, unknown>>;
  now: Date;
}

export type Formula = (row: Row, env: FormulaEnv) => unknown;

/** Every function a formula may call, with the fewest and most arguments it takes. */
export const FORMULA_FUNCTIONS: Readonly<Record<string, readonly [number, number]>> = {
  round: [1, 2], floor: [1, 1], ceil: [1, 1], abs: [1, 1], min: [1, Infinity], max: [1, Infinity],
  if: [3, 3], coalesce: [1, Infinity], number: [1, 1], text: [1, 1], lower: [1, 1], upper: [1, 1],
  trim: [1, 1], len: [1, 1], contains: [2, 2], startswith: [2, 2], endswith: [2, 2], replace: [3, 3],
  date: [1, 1], year: [1, 1], month: [1, 1], day: [1, 1], weekday: [1, 1], hour: [1, 1], days: [2, 2],
  today: [0, 0], now: [0, 0], prev: [1, 1], field: [1, 1],
};

/** Hand-typed formulas are short; these bounds keep a pathological one from hanging or overflowing. */
const MAX_LENGTH = 2000;
const MAX_NESTING = 32;
/**
 * The longest text a formula makes. Chained `replace` or `+` grow text exponentially (three
 * replaces of ten letters make 100 million characters), so longer text is missing instead.
 */
export const MAX_TEXT = 100_000;

// ---- Tokens ----------------------------------------------------------------------------------

type Token =
  | { t: "num"; v: number; at: number }
  | { t: "str"; v: string; at: number }
  | { t: "name"; v: string; at: number }
  | { t: "var"; v: string; path: string; at: number }
  | { t: "op"; v: string; at: number }
  | { t: "end"; at: number };

class FormulaError extends Error {}

const NUMBER = /(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/y;
const PATH = /[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)*/y;
const VAR = /\$([A-Za-z_][A-Za-z0-9_]*)((?:\.[A-Za-z0-9_]+)*)/y;
const OPS = ["==", "!=", "<=", ">=", "&&", "||", "+", "-", "*", "/", "%", "<", ">", "!", "(", ")", ","];
const ESCAPES: Record<string, string> = { n: "\n", t: "\t" };

function sticky(re: RegExp, text: string, at: number): RegExpExecArray | null {
  re.lastIndex = at;
  return re.exec(text);
}

function tokenize(text: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    const at = i + 1;
    if (/\s/.test(ch)) { i++; continue; }
    if (/[0-9.]/.test(ch)) {
      const m = sticky(NUMBER, text, i);
      if (!m) throw new FormulaError(`can't read "${ch}" at character ${at}`);
      out.push({ t: "num", v: Number(m[0]), at });
      i += m[0].length;
    } else if (ch === '"' || ch === "'") {
      let v = "";
      let j = i + 1;
      for (; j < text.length && text[j] !== ch; j++) {
        if (text[j] === "\\" && j + 1 < text.length) v += ESCAPES[text[++j]] ?? text[j];
        else v += text[j];
      }
      if (j >= text.length) throw new FormulaError(`the text starting at character ${at} needs a closing ${ch}`);
      out.push({ t: "str", v, at });
      i = j + 1;
    } else if (/[A-Za-z_]/.test(ch)) {
      const m = sticky(PATH, text, i)!;
      out.push({ t: "name", v: m[0], at });
      i += m[0].length;
    } else if (ch === "$") {
      const m = sticky(VAR, text, i);
      if (!m) throw new FormulaError(`"$" at character ${at} needs a name after it, e.g. $symbol`);
      out.push({ t: "var", v: m[1], path: m[2].slice(1), at });
      i += m[0].length;
    } else {
      const op = OPS.find((o) => text.startsWith(o, i));
      if (!op) {
        const hint = ch === "=" ? "; compare with ==" : ch === "&" ? "; use && for and" : ch === "|" ? "; use || for or" : "";
        throw new FormulaError(`can't read "${ch}" at character ${at}${hint}`);
      }
      out.push({ t: "op", v: op, at });
      i += op.length;
    }
  }
  out.push({ t: "end", at: text.length + 1 });
  return out;
}

// ---- Tree --------------------------------------------------------------------------------------

type Node =
  | { k: "lit"; v: unknown }
  | { k: "field"; path: string }
  | { k: "var"; name: string; path: string }
  | { k: "unary"; op: string; a: Node }
  | { k: "binary"; op: string; a: Node; b: Node }
  | { k: "call"; fn: string; args: Node[] };

/** Binary operators from loosest to tightest; each level is left-associative. */
const LEVELS = [["||"], ["&&"], ["==", "!="], ["<", "<=", ">", ">="], ["+", "-"], ["*", "/", "%"]];
const LITERALS: Record<string, unknown> = { true: true, false: false, null: null };

function plural(n: number): string {
  return `${n} argument${n === 1 ? "" : "s"}`;
}

function arity(fn: string, [min, max]: readonly [number, number]): string {
  if (max === Infinity) return `"${fn}" takes at least ${plural(min)}`;
  if (min === max) return min === 0 ? `"${fn}" takes no arguments` : `"${fn}" takes ${plural(min)}`;
  return `"${fn}" takes ${min} or ${plural(max)}`;
}

function parse(tokens: Token[]): Node {
  let pos = 0;
  let depth = 0;
  const peek = () => tokens[pos];
  const isOp = (v: string) => peek().t === "op" && (peek() as { v: string }).v === v;
  const describe = (tok: Token) => (tok.t === "end" ? "the end" : `character ${tok.at}`);
  const nest = <T>(f: () => T): T => {
    if (++depth > MAX_NESTING) throw new FormulaError(`the formula nests more than ${MAX_NESTING} levels deep`);
    const out = f();
    depth--;
    return out;
  };

  const binary = (level: number): Node => {
    if (level === LEVELS.length) return unary();
    let a = binary(level + 1);
    while (peek().t === "op" && LEVELS[level].includes((peek() as { v: string }).v)) {
      const op = (tokens[pos++] as { v: string }).v;
      a = { k: "binary", op, a, b: binary(level + 1) };
    }
    return a;
  };
  const unary = (): Node => {
    if (isOp("-") || isOp("!")) {
      const op = (tokens[pos++] as { v: string }).v;
      return nest(() => ({ k: "unary", op, a: unary() }));
    }
    return primary();
  };
  const primary = (): Node => {
    const tok = tokens[pos];
    if (tok.t === "num" || tok.t === "str") { pos++; return { k: "lit", v: tok.v }; }
    if (tok.t === "var") { pos++; return { k: "var", name: tok.v, path: tok.path }; }
    if (tok.t === "name") {
      pos++;
      if (isOp("(")) return call(tok.v, tok.at);
      if (Object.hasOwn(LITERALS, tok.v)) return { k: "lit", v: LITERALS[tok.v] };
      return { k: "field", path: tok.v };
    }
    if (tok.t === "op" && tok.v === "(") {
      pos++;
      const inner = nest(() => binary(0));
      if (!isOp(")")) throw new FormulaError(`expected ")" at ${describe(peek())}`);
      pos++;
      return inner;
    }
    if (tok.t === "end") throw new FormulaError("the formula ends where a value should be");
    throw new FormulaError(`expected a value at character ${tok.at}, not "${tok.v}"`);
  };
  const call = (fn: string, at: number): Node => {
    if (!Object.hasOwn(FORMULA_FUNCTIONS, fn)) throw new FormulaError(`unknown function "${fn}"`);
    pos++;
    const args = nest(() => {
      const list: Node[] = [];
      if (isOp(")")) return list;
      for (;;) {
        list.push(binary(0));
        if (!isOp(",")) return list;
        pos++;
      }
    });
    if (!isOp(")")) throw new FormulaError(`expected ")" to close ${fn}( from character ${at}, at ${describe(peek())}`);
    pos++;
    const range = FORMULA_FUNCTIONS[fn];
    if (args.length < range[0] || args.length > range[1]) throw new FormulaError(`${arity(fn, range)}, not ${args.length}`);
    return { k: "call", fn, args };
  };

  if (tokens[0].t === "end") throw new FormulaError("the formula is empty");
  const tree = binary(0);
  const rest = peek();
  if (rest.t !== "end") throw new FormulaError(`unexpected ${rest.t === "op" ? `"${rest.v}"` : "value"} at character ${rest.at}`);
  return tree;
}

function callsPrev(n: Node): boolean {
  if (n.k === "call") return n.fn === "prev" || n.args.some(callsPrev);
  if (n.k === "unary") return callsPrev(n.a);
  if (n.k === "binary") return callsPrev(n.a) || callsPrev(n.b);
  return false;
}

interface ParsedFormula {
  tree: Node;
  hasPrev: boolean;
  vars: string[];
  run?: Formula;
}

const PARSED_CACHE_MAX = 512;
const parsedCache = new Map<string, ParsedFormula | { error: string }>();

function getParsed(text: string): ParsedFormula | { error: string } {
  const hit = parsedCache.get(text);
  if (hit) return hit;
  let entry: ParsedFormula | { error: string };
  if (text.length > MAX_LENGTH) {
    entry = { error: `the formula is longer than ${MAX_LENGTH} characters` };
  } else {
    try {
      const tree = parse(tokenize(text));
      entry = { tree, hasPrev: callsPrev(tree), vars: [...varsIn(tree, new Set())] };
    } catch (e) {
      if (e instanceof FormulaError) entry = { error: e.message };
      else throw e;
    }
  }
  if (parsedCache.size >= PARSED_CACHE_MAX) parsedCache.clear();
  parsedCache.set(text, entry);
  return entry;
}

/**
 * Whether a `compute` map's formulas read only their own row, so computing a row doesn't depend
 * on which rows come before it: none calls prev. One that can't be read counts as not.
 */
export function computesRowByRow(compute: Record<string, string | number>): boolean {
  for (const text of Object.values(compute)) {
    const p = getParsed(String(text));
    if ("error" in p || p.hasPrev) return false;
  }
  return true;
}

/** The row fields a tree reads, by their first name, and the `$names` it reads; fields are "*" when `field()` names one only as it runs. */
function readsOf(n: Node, out: { fields: Set<string> | "*"; vars: Map<string, { name: string; path: string }> }): void {
  if (n.k === "field" && out.fields !== "*") {
    const dot = n.path.indexOf(".");
    out.fields.add(dot < 0 ? n.path : n.path.slice(0, dot));
  }
  if (n.k === "var") out.vars.set(`${n.name}.${n.path}`, { name: n.name, path: n.path });
  if (n.k === "call" && n.fn === "field") out.fields = "*";
  const kids = n.k === "unary" ? [n.a] : n.k === "binary" ? [n.a, n.b] : n.k === "call" ? n.args : [];
  for (let i = 0; i < kids.length; i++) readsOf(kids[i], out);
}

/**
 * What a formula reads, for working out what its result is made of: the row fields (or "*" when it
 * may read any, through `field()` with a name it works out) and the `$names` with the path read in
 * each; undefined when it can't be read.
 */
export function formulaReads(text: string): { fields: string[] | "*"; vars: { name: string; path: string }[] } | undefined {
  const p = getParsed(text);
  if ("error" in p) return undefined;
  const out = { fields: new Set<string>() as Set<string> | "*", vars: new Map<string, { name: string; path: string }>() };
  readsOf(p.tree, out);
  return { fields: out.fields === "*" ? "*" : [...out.fields], vars: [...out.vars.values()] };
}

const UNIT_WORDS: Record<string, string> = { "+": "add", "-": "subtract", "<": "compare", ">": "compare", "<=": "compare", ">=": "compare", "==": "compare", "!=": "compare" };

/**
 * The unit a formula's result is in, from the units of the fields it reads (`unitOf`), or why its
 * units don't go together. Adding, subtracting, comparing and choosing between (`min`, `max`,
 * `if`, `coalesce`) need the same unit on both sides; a plain number goes with any. A unit times or
 * over a plain number keeps the unit; a unit over a unit, or times another, is a plain number, and
 * so is a unit times or over a `$name` (a rate turns dollars into something else). Two units of one
 * measure (kg and lb) still don't add: nothing here converts.
 */
export function formulaUnit(text: string, unitOf: (field: string) => string | undefined): { unit?: string } | { error: string } {
  const p = getParsed(text);
  if ("error" in p) return { error: p.error };
  const agree = (units: (string | undefined)[], doing: string): string | undefined => {
    let first: string | undefined;
    for (let i = 0; i < units.length; i++) {
      const u = units[i];
      if (u === undefined) continue;
      if (first === undefined) first = u;
      else if (first !== u) throw new FormulaError(`can't ${doing} ${first} and ${u}`);
    }
    return first;
  };
  const of = (n: Node): { unit: string | undefined; hasVar: boolean } => {
    switch (n.k) {
      case "var": return { unit: undefined, hasVar: true };
      case "field": return { unit: unitOf(n.path), hasVar: false };
      case "unary": return of(n.a);
      case "binary": {
        const ra = of(n.a), rb = of(n.b);
        const hasVar = ra.hasVar || rb.hasVar;
        const word = UNIT_WORDS[n.op];
        if (word) {
          const unit = agree([ra.unit, rb.unit], word);
          return { unit: word === "compare" ? undefined : unit, hasVar };
        }
        // A `$name` is a number of the note's own, most often a rate: what it turns a unit into, nothing here knows.
        if ((n.op === "*" || n.op === "/") && hasVar) return { unit: undefined, hasVar };
        if (n.op === "*") return { unit: ra.unit !== undefined && rb.unit !== undefined ? undefined : ra.unit ?? rb.unit, hasVar };
        if (n.op === "/" || n.op === "%") return { unit: rb.unit === undefined ? ra.unit : undefined, hasVar };
        return { unit: undefined, hasVar };
      }
      case "call": {
        const args = n.args.map(of);
        let hasVar = false;
        for (let i = 0; i < args.length; i++) if (args[i].hasVar) { hasVar = true; break; }
        if (n.fn === "round" || n.fn === "floor" || n.fn === "ceil" || n.fn === "abs" || n.fn === "number" || n.fn === "prev") return { unit: args[0]?.unit, hasVar };
        if (n.fn === "min" || n.fn === "max" || n.fn === "coalesce") return { unit: agree(args.map((a) => a.unit), n.fn === "coalesce" ? "choose between" : `take the ${n.fn} of`), hasVar };
        if (n.fn === "if") return { unit: agree([args[1]?.unit, args[2]?.unit], "choose between"), hasVar };
        const named = n.args[0];
        if (n.fn === "field" && named?.k === "lit" && typeof named.v === "string") return { unit: unitOf(named.v), hasVar };
        return { unit: undefined, hasVar };
      }
      default: return { unit: undefined, hasVar: false };
    }
  };
  try {
    const { unit } = of(p.tree);
    return unit === undefined ? {} : { unit };
  } catch (e) {
    if (e instanceof FormulaError) return { error: e.message };
    throw e;
  }
}

/** The field paths a formula reads as written (`settled.amount`, not `settled`); undefined when it can't be read. */
export function fieldPaths(text: string): string[] | undefined {
  const p = getParsed(text);
  if ("error" in p) return undefined;
  const walk = (n: Node, out: Set<string>): Set<string> => {
    if (n.k === "field") out.add(n.path);
    else if (n.k === "unary") walk(n.a, out);
    else if (n.k === "binary") { walk(n.a, out); walk(n.b, out); }
    else if (n.k === "call") for (let i = 0; i < n.args.length; i++) walk(n.args[i], out);
    return out;
  };
  return [...walk(p.tree, new Set())];
}

function varsIn(n: Node, out: Set<string>): Set<string> {
  if (n.k === "var") out.add(n.name);
  else if (n.k === "unary") varsIn(n.a, out);
  else if (n.k === "binary") { varsIn(n.a, out); varsIn(n.b, out); }
  else if (n.k === "call") for (const a of n.args) varsIn(a, out);
  return out;
}

// ---- Values ------------------------------------------------------------------------------------

/** A number for arithmetic: numbers and numeric text; true/false and anything else aren't. */
function num(v: unknown): number | undefined {
  return typeof v === "boolean" ? undefined : toNumber(v);
}

function str(v: unknown): string {
  if (typeof v === "string") return v;
  if (v instanceof Date) return stampDate(v);
  if (v !== null && typeof v === "object") return JSON.stringify(v);
  return String(v);
}

function truthy(v: unknown): boolean {
  return v !== null && v !== undefined && v !== false && v !== 0 && v !== "" && !Number.isNaN(v);
}

const missing = (v: unknown) => v === null || v === undefined;

function arithmetic(f: (a: number, b: number) => number): (a: unknown, b: unknown) => unknown {
  return (a, b) => {
    const x = num(a), y = num(b);
    if (x === undefined || y === undefined) return null;
    const r = f(x, y);
    return Number.isFinite(r) ? r : null;
  };
}

/** Numbers compare as numbers, dates as times (a stamp's offset counts), text as text; anything else, or a missing value, doesn't compare. */
function compare(a: unknown, b: unknown): number | undefined {
  if (missing(a) || missing(b)) return undefined;
  const x = num(a), y = num(b);
  if (x !== undefined && y !== undefined) return x - y;
  if (typeof a === "string" && typeof b === "string") {
    const ta = toTime(a), tb = toTime(b);
    if (ta !== undefined && tb !== undefined) return ta - tb;
    return a < b ? -1 : a > b ? 1 : 0;
  }
  return undefined;
}

/** A missing value equals "" and another missing value, as in `where`; it equals nothing else. */
function equal(a: unknown, b: unknown): boolean {
  if (missing(a) || missing(b)) return (missing(a) || a === "") && (missing(b) || b === "");
  const x = num(a), y = num(b);
  return x !== undefined && y !== undefined ? x === y : str(a) === str(b);
}

const ordered = (test: (c: number) => boolean) => (a: unknown, b: unknown) => {
  const c = compare(a, b);
  return c === undefined ? null : test(c);
};

const addNum = arithmetic((x, y) => x + y);

const BINARY: Record<string, (a: unknown, b: unknown) => unknown> = {
  "+": (a, b) => {
    if (typeof a !== "string" && typeof b !== "string") return addNum(a, b);
    if (missing(a) || missing(b)) return null;
    const x = str(a), y = str(b);
    return x.length + y.length > MAX_TEXT ? null : x + y;
  },
  "-": arithmetic((x, y) => x - y),
  "*": arithmetic((x, y) => x * y),
  "/": arithmetic((x, y) => x / y),
  "%": arithmetic((x, y) => x % y),
  "==": equal,
  "!=": (a, b) => !equal(a, b),
  "<": ordered((c) => c < 0),
  "<=": ordered((c) => c <= 0),
  ">": ordered((c) => c > 0),
  ">=": ordered((c) => c >= 0),
};

const DAY = 86_400_000;

function roundVal(x: unknown, digits: unknown): unknown {
  const n = num(x);
  const d = digits === undefined ? 0 : num(digits);
  if (n === undefined || d === undefined) return null;
  const f = 10 ** Math.trunc(d);
  // toPrecision drops binary noise first, so 1.005 rounds to 1.01 as typed.
  const r = Math.round(Number((Math.abs(n) * f).toPrecision(15))) / f;
  return n < 0 ? -r || 0 : r;
}

function daysVal(a: unknown, b: unknown): unknown {
  const ta = wallTime(a), tb = wallTime(b);
  if (ta === undefined || tb === undefined) return null;
  const da = new Date(ta), db = new Date(tb);
  return (Date.UTC(db.getFullYear(), db.getMonth(), db.getDate()) - Date.UTC(da.getFullYear(), da.getMonth(), da.getDate())) / DAY;
}

let cachedNowMs = NaN;
let cachedNowParts: { at: string; date: string; time: string } | undefined;

function nowParts(now: Date): { at: string; date: string; time: string } {
  const ms = now.getTime();
  if (ms !== cachedNowMs || !cachedNowParts) {
    cachedNowMs = ms;
    cachedNowParts = stampParts(now);
  }
  return cachedNowParts;
}

// ---- Compiling ---------------------------------------------------------------------------------

function compile(n: Node): Formula {
  switch (n.k) {
    case "lit": { const v = n.v; return () => v; }
    case "field": { const get = compilePath(n.path); return (row) => get(row); }
    case "var": {
      const { name, path } = n;
      const get = path ? compilePath(path) : undefined;
      return (_row, env) => {
        const base = Object.hasOwn(env.vars, name) ? env.vars[name] : undefined;
        return get ? get(base) : base;
      };
    }
    case "unary": {
      const a = compile(n.a);
      if (n.op === "!") return (row, env) => !truthy(a(row, env));
      return (row, env) => { const x = num(a(row, env)); return x === undefined ? null : -x || 0; };
    }
    case "binary": {
      const a = compile(n.a), b = compile(n.b);
      if (n.op === "&&") return (row, env) => truthy(a(row, env)) && truthy(b(row, env));
      if (n.op === "||") return (row, env) => truthy(a(row, env)) || truthy(b(row, env));
      const f = BINARY[n.op];
      return (row, env) => f(a(row, env), b(row, env));
    }
    case "call": return compileCall(n.fn, n.args.map(compile));
  }
}

function compileCall(fn: string, args: Formula[]): Formula {
  const [a0, a1, a2] = args;
  switch (fn) {
    case "if": return (row, env) => (truthy(a0(row, env)) ? a1(row, env) : a2(row, env));
    case "coalesce":
      return (row, env) => {
        for (let i = 0; i < args.length; i++) {
          const v = args[i](row, env);
          if (!missing(v)) return v;
        }
        return null;
      };
    case "prev":
      return (_row, env) => {
        const prev = env.prev;
        if (!prev) return null;
        env.prev = undefined;
        try {
          return a0(prev, env);
        } finally {
          env.prev = prev;
        }
      };
    case "field":
      return (row, env) => { const k = a0(row, env); return missing(k) ? null : getPath(row, str(k)); };
    case "today": return (_row, env) => nowParts(env.now).date;
    case "now": return (_row, env) => nowParts(env.now).at;
    case "round": return a1
      ? (row, env) => roundVal(a0(row, env), a1(row, env))
      : (row, env) => roundVal(a0(row, env), undefined);
    case "floor": return (row, env) => { const n = num(a0(row, env)); return n === undefined ? null : Math.floor(n); };
    case "ceil": return (row, env) => { const n = num(a0(row, env)); return n === undefined ? null : Math.ceil(n); };
    case "abs": return (row, env) => { const n = num(a0(row, env)); return n === undefined ? null : Math.abs(n); };
    case "min":
      return (row, env) => {
        let best = Infinity, found = false;
        for (let i = 0; i < args.length; i++) {
          const n = num(args[i](row, env));
          if (n !== undefined) { found = true; if (n < best) best = n; }
        }
        return found ? best : null;
      };
    case "max":
      return (row, env) => {
        let best = -Infinity, found = false;
        for (let i = 0; i < args.length; i++) {
          const n = num(args[i](row, env));
          if (n !== undefined) { found = true; if (n > best) best = n; }
        }
        return found ? best : null;
      };
    case "number": return (row, env) => toNumber(a0(row, env)) ?? null;
    case "text": return (row, env) => { const x = a0(row, env); return missing(x) ? null : str(x); };
    case "lower": return (row, env) => { const x = a0(row, env); return missing(x) ? null : str(x).toLowerCase(); };
    case "upper": return (row, env) => { const x = a0(row, env); return missing(x) ? null : str(x).toUpperCase(); };
    case "trim": return (row, env) => { const x = a0(row, env); return missing(x) ? null : str(x).trim(); };
    case "len": return (row, env) => { const x = a0(row, env); return missing(x) ? null : Array.isArray(x) ? x.length : str(x).length; };
    case "contains":
      return (row, env) => {
        const t = a0(row, env), part = a1(row, env);
        if (missing(t) || missing(part)) return null;
        return Array.isArray(t) ? t.some((v) => equal(v, part)) : str(t).includes(str(part));
      };
    case "startswith":
      return (row, env) => {
        const s = a0(row, env), part = a1(row, env);
        return missing(s) || missing(part) ? null : str(s).startsWith(str(part));
      };
    case "endswith":
      return (row, env) => {
        const s = a0(row, env), part = a1(row, env);
        return missing(s) || missing(part) ? null : str(s).endsWith(str(part));
      };
    case "replace":
      return (row, env) => {
        const v0 = a0(row, env), v1 = a1(row, env), v2 = a2(row, env);
        if (missing(v0) || missing(v1) || missing(v2)) return null;
        const s = str(v0), from = str(v1), to = str(v2);
        if (from === "") return s;
        const parts = s.split(from);
        return s.length + (parts.length - 1) * (to.length - from.length) > MAX_TEXT ? null : parts.join(to);
      };
    case "date": return (row, env) => { const t = wallTime(a0(row, env)); return t === undefined ? null : stampDate(new Date(t)); };
    case "year": return (row, env) => { const t = wallTime(a0(row, env)); return t === undefined ? null : new Date(t).getFullYear(); };
    case "month": return (row, env) => { const t = wallTime(a0(row, env)); return t === undefined ? null : new Date(t).getMonth() + 1; };
    case "day": return (row, env) => { const t = wallTime(a0(row, env)); return t === undefined ? null : new Date(t).getDate(); };
    case "weekday": return (row, env) => { const t = wallTime(a0(row, env)); return t === undefined ? null : ((new Date(t).getDay() + 6) % 7) + 1; };
    case "hour": return (row, env) => { const t = wallTime(a0(row, env)); return t === undefined ? null : new Date(t).getHours(); };
    case "days": return (row, env) => daysVal(a0(row, env), a1(row, env));
    default: return () => null;
  }
}

/** What a run gives back: null for missing and non-finite values, and for text longer than MAX_TEXT. */
function settle(v: unknown): unknown {
  if (v === undefined || (typeof v === "number" && !Number.isFinite(v))) return null;
  if (typeof v === "string" && v.length > MAX_TEXT) return null;
  return v;
}

/**
 * Compiles one formula. With `knownVars`, a `$name` outside it is an error; with `noPrev`, so is
 * prev. `vars` lists the `$names` the formula reads. Messages have no location prefix.
 */
export function compileFormula(text: string, knownVars?: ReadonlySet<string>, noPrev = false): { run: Formula; vars: string[] } | { error: string } {
  const p = getParsed(text);
  if ("error" in p) return p;
  if (noPrev && p.hasPrev) return { error: "prev reads the row before, and a row being saved has none" };
  if (knownVars) {
    for (let i = 0; i < p.vars.length; i++) {
      if (!knownVars.has(p.vars[i])) return { error: `$${p.vars[i]} isn't an input or param` };
    }
  }
  if (!p.run) {
    const f = compile(p.tree);
    p.run = (row, env) => {
      try {
        return settle(f(row, env));
      } catch {
        return null;
      }
    };
  }
  return { run: p.run, vars: p.vars };
}

/** Check-time problems with a `compute` map, as `compute.<name>: <problem>`. */
export function computeErrors(compute: Record<string, string | number>, knownVars?: ReadonlySet<string>): string[] {
  return Object.entries(compute).flatMap(([name, text]) => {
    const f = compileFormula(String(text), knownVars);
    return "error" in f ? [`compute.${name}: ${f.error}`] : [];
  });
}

/** The formula a `row:` value holds: the text after a leading `=`; undefined for a value filled as text. */
export function rowFormula(value: unknown): string | undefined {
  return typeof value === "string" && value.startsWith("=") ? value.slice(1) : undefined;
}

/** Check-time problems with the formulas among a `row:` map's values, as `row.<field>: <problem>`. */
export function rowFormulaErrors(row: Record<string, unknown>): string[] {
  return Object.entries(row).flatMap(([field, value]) => {
    const text = rowFormula(value);
    const f = text === undefined ? undefined : compileFormula(text, undefined, true);
    return f && "error" in f ? [`row.${field}: ${f.error}`] : [];
  });
}

const isRow = (v: unknown): v is Row => v !== null && typeof v === "object" && !Array.isArray(v) && !(v instanceof Date);

/**
 * `compute` as one step: each row is copied (cached responses are shared) and gets a column per
 * formula, in the order typed, so later formulas see earlier columns. A single object is one row;
 * anything else passes through. Formulas that don't compile were reported at check time and are skipped.
 */
export function compileCompute(compute: Record<string, string | number>, vars: Readonly<Record<string, unknown>>, now: Date): (data: unknown) => unknown {
  const columns: [string, Formula][] = [];
  for (const [name, text] of Object.entries(compute)) {
    const f = compileFormula(String(text));
    if ("run" in f) columns.push([name, f.run]);
  }
  const colLen = columns.length;
  const env: FormulaEnv = { prev: undefined, vars, now };
  const add = (source: Row, prev: Row | undefined): Row => {
    const row = copyRow(source);
    env.prev = prev;
    for (let j = 0; j < colLen; j++) {
      const [name, run] = columns[j];
      row[name] = run(row, env);
    }
    return row;
  };
  return (data) => {
    if (isRow(data)) return add(data, undefined);
    if (!Array.isArray(data)) return data;
    const n = data.length;
    const out = new Array<unknown>(n);
    let prev: Row | undefined;
    for (let i = 0; i < n; i++) {
      const r: unknown = data[i];
      out[i] = isRow(r) ? (prev = add(r, prev)) : r;
    }
    env.prev = undefined;
    return out;
  };
}
