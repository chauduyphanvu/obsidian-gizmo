import { extent, toNumber, type Row } from "./data.ts";
import { asWritten, buildGuesser } from "./guess.ts";
import { isPlainObject, readFields } from "./keys.ts";
import { rowIdOf } from "./ledger-store.ts";
import { lineOf } from "./kind.ts";
import { DAY, wallTime } from "./time.ts";
import { textOf } from "./text.ts";

/**
 * How two rows of a kind are told to be the same thing, field by field, as a kind's `match:` says:
 * the same value (`exact`), numbers at most `by` apart, numbers at most `pct` percent of the planned
 * or logged row's apart, dates at most `days` calendar days apart, or texts one of which holds the
 * other, case and spacing aside (`contains`).
 */
export type FieldRule =
  | { kind: "exact" }
  | { kind: "near"; by: number }
  | { kind: "percent"; pct: number }
  | { kind: "days"; days: number }
  | { kind: "contains" };
export type FieldRules = Record<string, FieldRule>;
/** One set of field rules, or several, any one of which pairs two rows: earlier ones first. */
export type MatchRule = FieldRules | FieldRules[];

const alternatives = (rule: MatchRule): FieldRules[] => (Array.isArray(rule) ? rule : [rule]);

/** Whether a rule pairs anything at all: one with no field pairs nothing. */
export function hasRule(rule: MatchRule): boolean {
  return alternatives(rule).some((r) => Object.keys(r).length > 0);
}

/**
 * The rule of a kind with no `match:`: each number field the same, and `at` at most 2 days apart.
 * A kind with no number field has none, since any two of its rows near in time would pair.
 */
function defaultRule(fields: Record<string, string | string[]>): MatchRule {
  const rule: FieldRules = Object.fromEntries(Object.entries(fields).filter(([, type]) => type === "number").map(([f]) => [f, { kind: "exact" }]));
  return Object.keys(rule).length ? { ...rule, at: { kind: "days", days: 2 } } : {};
}

const EXAMPLE = "e.g. match: {amount: exact, at: 2d}";

/** One set of field rules, each a field of the kind (or `at`); `at` names it in messages. What can't be used is told and left out. */
function readRules(value: Record<string, unknown>, fields: Record<string, string | string[]>, at: string, errors: string[]): FieldRules {
  const rule: FieldRules = {};
  for (const [field, how] of Object.entries(value)) {
    const type = field === "at" ? "at" : fields[field];
    if (type === undefined) {
      errors.push(`${at}: "${field}" isn't a field of the kind; its fields are ${["at", ...Object.keys(fields)].join(", ")}`);
      continue;
    }
    const text = typeof how === "string" ? how.trim() : undefined;
    const days = text === undefined ? null : /^(\d{1,3})d$/.exec(text);
    const pct = text === undefined ? null : /^(\d{1,3}(?:\.\d+)?)%$/.exec(text);
    const isText = type === "text" || type === "textarea";
    if (how === "exact") rule[field] = { kind: "exact" };
    else if (typeof how === "number" && how >= 0 && type === "number") rule[field] = { kind: "near", by: how };
    else if (pct && type === "number" && Number(pct[1]) <= 100) rule[field] = { kind: "percent", pct: Number(pct[1]) };
    else if (days && (type === "at" || type === "date")) rule[field] = { kind: "days", days: Number(days[1]) };
    else if (how === "contains" && isText) rule[field] = { kind: "contains" };
    else {
      const takes = type === "number" ? "exact, a number (e.g. 0.5) or a percent up to 100% (e.g. 20%)"
        : type === "at" || type === "date" ? "exact or a number of days, e.g. 2d"
        : isText ? "exact or contains" : "exact";
      errors.push(`${at}: ${field} takes ${takes}, not ${JSON.stringify(how)}`);
    }
  }
  return rule;
}

/**
 * A kind's `match:` against its fields: a set of field rules, or a list of them, any one of which
 * pairs two rows. Each field rule is `exact`; a number, or a percent, for a number field; `Nd` for a
 * date field or `at`; or `contains` for a text field. What can't be used is told and left out.
 * Without one, the default rule; one given replaces it whole.
 */
export function readMatch(value: unknown, fields: Record<string, string | string[]>): { rule: MatchRule; errors: string[] } {
  const errors: string[] = [];
  if (value === undefined || value === null) return { rule: defaultRule(fields), errors };
  if (Array.isArray(value)) {
    if (!value.length || !value.every(isPlainObject)) return { rule: {}, errors: [`match must be a set of field: how, or a list of them, ${EXAMPLE}`] };
    return { rule: value.map((v, i) => readRules(v, fields, `match ${i + 1}`, errors)), errors };
  }
  if (!isPlainObject(value)) return { rule: {}, errors: [`match must be a set of field: how, ${EXAMPLE}`] };
  return { rule: readRules(value, fields, "match", errors), errors };
}

/** A kind note's `match:` (or the default) as a rule, leaving out what it can't use; no rule for any other note. */
export function ruleOf(kindFm: Record<string, unknown> | undefined): MatchRule {
  const fields = kindFm?.fields;
  if (!isPlainObject(fields)) return {};
  return readMatch(kindFm!.match, readFields(fields).types).rule;
}

/** A date as a day number, from the clock where it was written, so every device counts the same days. */
function dayOf(v: unknown): number | undefined {
  const t = wallTime(v);
  if (t === undefined) return undefined;
  const d = new Date(t);
  return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / DAY;
}

const same = (a: unknown, b: unknown) => {
  const x = toNumber(a), y = toNumber(b);
  if (x !== undefined && y !== undefined) return x === y;
  return (a ?? "") === (b ?? "") || textOf(a ?? "") === textOf(b ?? "");
};

const folded = (v: unknown) => textOf(v ?? "").trim().replace(/\s+/g, " ").toLowerCase();

/** One text holds the other, case and spacing aside; two empty ones agree, and an empty one holds nothing. */
function holds(a: unknown, b: unknown): boolean {
  const x = folded(a), y = folded(b);
  if (!x || !y) return x === y;
  return x.includes(y) || y.includes(x);
}

/**
 * Whether a row is the same thing as `base` (the planned row it may settle, or the logged row a
 * row from a file may pair with) under one set of field rules: every field it names agrees. A
 * percent is of `base`'s number, so every device reads it alike. One that names none pairs nothing.
 */
function fitsRules(row: Row, base: Row, rule: FieldRules): boolean {
  const entries = Object.entries(rule);
  if (!entries.length) return false;
  return entries.every(([field, how]) => {
    if (how.kind === "exact") return same(row[field], base[field]);
    if (how.kind === "contains") return holds(row[field], base[field]);
    if (how.kind === "near" || how.kind === "percent") {
      const x = toNumber(row[field]), y = toNumber(base[field]);
      if (x === undefined || y === undefined) return false;
      const by = how.kind === "near" ? how.by : (Math.abs(y) * how.pct) / 100;
      return Math.abs(x - y) <= by + 1e-9;
    }
    const x = dayOf(row[field]), y = dayOf(base[field]);
    return x !== undefined && y !== undefined && Math.abs(x - y) <= how.days;
  });
}

/** The first of a rule's sets that pairs `row` with `base`, by its place; undefined when none does. */
function fitting(row: Row, base: Row, rule: MatchRule): number | undefined {
  const i = alternatives(rule).findIndex((r) => fitsRules(row, base, r));
  return i < 0 ? undefined : i;
}

/** How far apart two rows are in time, by the date fields of the rule's set that pairs them: nearer pairs first. */
function apart(a: Row, b: Row, rule: FieldRules): number {
  let d = 0;
  for (const [field, how] of Object.entries(rule)) if (how.kind === "days") d += Math.abs((wallTime(a[field]) ?? 0) - (wallTime(b[field]) ?? 0));
  return d;
}

/**
 * The date field every set of a rule bounds, with the most days any of them allows; undefined when
 * a set bounds none, or they bound different fields, and then no day is out of reach.
 */
function reachOf(rule: MatchRule): { field: string; days: number } | undefined {
  let out: { field: string; days: number } | undefined;
  for (const r of alternatives(rule).filter((x) => Object.keys(x).length)) {
    const date = Object.entries(r).find(([, how]) => how.kind === "days") as [string, { days: number }] | undefined;
    if (!date || (out && out.field !== date[0])) return undefined;
    out = { field: date[0], days: Math.max(out?.days ?? 0, date[1].days) };
  }
  return out;
}

const idOf = (r: Row) => rowIdOf(r) ?? "";

interface CompiledSet {
  entries: [string, FieldRule][];
  daysFields: string[];
  exactField?: string;
  daysRule?: { field: string; days: number };
}

function compileRuleSets(rule: MatchRule): CompiledSet[] {
  const raw = alternatives(rule);
  const out: CompiledSet[] = [];
  for (let i = 0; i < raw.length; i++) {
    const entries = Object.entries(raw[i]);
    const daysFields: string[] = [];
    let exactField: string | undefined;
    let daysRule: { field: string; days: number } | undefined;
    for (let j = 0; j < entries.length; j++) {
      const [field, how] = entries[j];
      if (how.kind === "days") {
        daysFields.push(field);
        if (!daysRule || how.days < daysRule.days) daysRule = { field, days: how.days };
      } else if (how.kind === "exact" && exactField === undefined) {
        exactField = field;
      }
    }
    out.push({ entries, daysFields, exactField, daysRule });
  }
  return out;
}

interface RowCache {
  num: Map<string, (number | undefined)[]>;
  str: Map<string, string[]>;
  fold: Map<string, string[]>;
  day: Map<string, (number | undefined)[]>;
  wall: Map<string, number[]>;
  ids: string[];
}

function buildRowCache(rows: readonly Row[], sets: readonly CompiledSet[]): RowCache {
  const n = rows.length;
  const needNum = new Set<string>();
  const needStr = new Set<string>();
  const needFold = new Set<string>();
  const needDay = new Set<string>();
  for (let s = 0; s < sets.length; s++) {
    const entries = sets[s].entries;
    for (let j = 0; j < entries.length; j++) {
      const [field, how] = entries[j];
      if (how.kind === "exact") { needNum.add(field); needStr.add(field); }
      else if (how.kind === "near" || how.kind === "percent") needNum.add(field);
      else if (how.kind === "contains") needFold.add(field);
      else needDay.add(field);
    }
  }
  const num = new Map<string, (number | undefined)[]>();
  for (const f of needNum) {
    const arr = new Array<number | undefined>(n);
    for (let i = 0; i < n; i++) arr[i] = toNumber(rows[i][f]);
    num.set(f, arr);
  }
  const str = new Map<string, string[]>();
  for (const f of needStr) {
    const arr = new Array<string>(n);
    for (let i = 0; i < n; i++) {
      const v = rows[i][f];
      arr[i] = v === undefined || v === null ? "" : textOf(v);
    }
    str.set(f, arr);
  }
  const fold = new Map<string, string[]>();
  for (const f of needFold) {
    const arr = new Array<string>(n);
    for (let i = 0; i < n; i++) arr[i] = folded(rows[i][f]);
    fold.set(f, arr);
  }
  const day = new Map<string, (number | undefined)[]>();
  const wall = new Map<string, number[]>();
  for (const f of needDay) {
    const dArr = new Array<number | undefined>(n);
    const wArr = new Array<number>(n);
    for (let i = 0; i < n; i++) {
      const t = wallTime(rows[i][f]);
      if (t === undefined) {
        dArr[i] = undefined;
        wArr[i] = 0;
      } else {
        wArr[i] = t;
        const d = new Date(t);
        dArr[i] = Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / DAY;
      }
    }
    day.set(f, dArr);
    wall.set(f, wArr);
  }
  const ids = new Array<string>(n);
  for (let i = 0; i < n; i++) ids[i] = idOf(rows[i]);
  return { num, str, fold, day, wall, ids };
}

function fitsCached(ai: number, li: number, aCache: RowCache, lCache: RowCache, aRow: Row, lRow: Row, entries: [string, FieldRule][]): boolean {
  if (entries.length === 0) return false;
  for (let j = 0; j < entries.length; j++) {
    const [field, how] = entries[j];
    if (how.kind === "exact") {
      const x = aCache.num.get(field)![ai], y = lCache.num.get(field)![li];
      if (x !== undefined && y !== undefined) {
        if (x !== y) return false;
      } else if ((aRow[field] ?? "") !== (lRow[field] ?? "") && aCache.str.get(field)![ai] !== lCache.str.get(field)![li]) {
        return false;
      }
    } else if (how.kind === "contains") {
      const x = aCache.fold.get(field)![ai], y = lCache.fold.get(field)![li];
      if (!x || !y) { if (x !== y) return false; }
      else if (!x.includes(y) && !y.includes(x)) return false;
    } else if (how.kind === "near" || how.kind === "percent") {
      const x = aCache.num.get(field)![ai], y = lCache.num.get(field)![li];
      if (x === undefined || y === undefined) return false;
      const by = how.kind === "near" ? how.by : (Math.abs(y) * how.pct) / 100;
      if (Math.abs(x - y) > by + 1e-9) return false;
    } else {
      const x = aCache.day.get(field)![ai], y = lCache.day.get(field)![li];
      if (x === undefined || y === undefined || Math.abs(x - y) > how.days) return false;
    }
  }
  return true;
}

function apartCached(ai: number, li: number, aCache: RowCache, lCache: RowCache, daysFields: string[]): number {
  let d = 0;
  for (let j = 0; j < daysFields.length; j++) {
    const f = daysFields[j];
    d += Math.abs(aCache.wall.get(f)![ai] - lCache.wall.get(f)![li]);
  }
  return d;
}

function lowerBound(arr: readonly number[], target: number): number {
  let lo = 0, hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** What pairing a kind's imported rows with its logged rows found. */
export interface Matched {
  pairs: { attested: Row; logged: Row }[];
  /** Imported rows nothing logged pairs with. */
  attestedOnly: Row[];
  /** Logged rows, in the days the imported rows cover, that no imported row pairs with. */
  loggedOnly: Row[];
  /** Logged rows like one already paired with an imported row: the same thing logged twice. */
  loggedTwice: Row[];
}

/**
 * Pairs a kind's imported rows with its logged rows, one to one under `rule`: by the first of its
 * sets that pairs them, then the nearest in time, ties by the imported row's id, then the logged
 * row's, so every device finds the same pairs. A percent is of the logged row's number.
 * Imported rows already paired (`matched`) or set aside (dismissed) take no part, nor do the logged
 * rows they are paired with, nor rows accepted from a file (`imported`): two rows of one export are
 * two charges, so only rows logged by hand pair. With a date in the rule, logged rows outside the
 * days the imported rows cover are no part of it; with no rule, no logged row is.
 */
export function matchRows(attested: readonly Row[], logged: readonly Row[], rule: MatchRule): Matched {
  const taken = new Set<string>();
  const open: Row[] = [];
  for (let i = 0; i < attested.length; i++) {
    const r = attested[i];
    if (typeof r.matched === "string") taken.add(r.matched);
    if (lineOf(r) === "attested" && (r.matched === undefined || r.matched === null || r.matched === "")) open.push(r);
  }
  const reach = reachOf(rule);
  let hasBounds = false, minBound = 0, maxBound = 0;
  if (reach && open.length) {
    const days: number[] = [];
    for (let i = 0; i < open.length; i++) {
      const d = dayOf(open[i][reach.field]);
      if (d !== undefined) days.push(d);
    }
    if (days.length) {
      const [lo, hi] = extent(days);
      minBound = lo - reach.days;
      maxBound = hi + reach.days;
      hasBounds = true;
    }
  }
  const ruled = hasRule(rule);
  const free: Row[] = [];
  if (ruled) {
    for (let i = 0; i < logged.length; i++) {
      const r = logged[i];
      if (lineOf(r) !== "logged") continue;
      if (r.imported !== undefined && r.imported !== null && r.imported !== "") continue;
      if (taken.has(idOf(r))) continue;
      if (hasBounds) {
        const d = dayOf(r[reach!.field]);
        if (d === undefined || d < minBound || d > maxBound) continue;
      }
      free.push(r);
    }
  }

  const sets = compileRuleSets(rule);
  const candidates: { a: Row; l: Row; k: number; d: number; idA: string; idL: string }[] = [];

  if (open.length > 0 && free.length > 0 && sets.length > 0) {
    const aCache = buildRowCache(open, sets);
    const lCache = buildRowCache(free, sets);

    // Build per-set index over `free` (exact hash bucket when available, else sorted day range).
    type SetIndex =
      | { kind: "exact"; field: string; byNum: Map<number, number[]>; byStr: Map<string, number[]> }
      | { kind: "days"; field: string; days: number; sortedDays: number[]; sortedIdx: number[] }
      | { kind: "scan" };

    const indexes: SetIndex[] = sets.map((s) => {
      if (s.entries.length === 0) return { kind: "scan" };
      if (s.exactField !== undefined) {
        const f = s.exactField;
        const nums = lCache.num.get(f)!;
        const strs = lCache.str.get(f)!;
        const byNum = new Map<number, number[]>();
        const byStr = new Map<string, number[]>();
        for (let li = 0; li < free.length; li++) {
          const nv = nums[li];
          if (nv !== undefined) {
            let bucket = byNum.get(nv);
            if (!bucket) byNum.set(nv, (bucket = []));
            bucket.push(li);
          }
          const sv = strs[li];
          let sBucket = byStr.get(sv);
          if (!sBucket) byStr.set(sv, (sBucket = []));
          sBucket.push(li);
        }
        return { kind: "exact", field: f, byNum, byStr };
      }
      if (s.daysRule !== undefined) {
        const f = s.daysRule.field;
        const dArr = lCache.day.get(f)!;
        const pairs: { day: number; li: number }[] = [];
        for (let li = 0; li < free.length; li++) {
          const d = dArr[li];
          if (d !== undefined) pairs.push({ day: d, li });
        }
        pairs.sort((x, y) => x.day - y.day);
        const sortedDays = new Array<number>(pairs.length);
        const sortedIdx = new Array<number>(pairs.length);
        for (let i = 0; i < pairs.length; i++) { sortedDays[i] = pairs[i].day; sortedIdx[i] = pairs[i].li; }
        return { kind: "days", field: f, days: s.daysRule.days, sortedDays, sortedIdx };
      }
      return { kind: "scan" };
    });

    // For multi-set rules, keep the earliest matching set k per (ai, li).
    const multi = sets.length > 1;
    const seenLi = multi ? new Int32Array(free.length) : undefined;
    const exactSeen = new Int32Array(free.length);
    let exactGen = 0;

    for (let ai = 0; ai < open.length; ai++) {
      const a = open[ai];
      const idA = aCache.ids[ai];
      const gen = ai + 1;
      for (let k = 0; k < sets.length; k++) {
        const s = sets[k];
        if (s.entries.length === 0) continue;
        const idx = indexes[k];

        const testLi = (li: number) => {
          if (multi && seenLi![li] === gen) return;
          if (fitsCached(ai, li, aCache, lCache, a, free[li], s.entries)) {
            if (multi) seenLi![li] = gen;
            candidates.push({ a, l: free[li], k, d: apartCached(ai, li, aCache, lCache, s.daysFields), idA, idL: lCache.ids[li] });
          }
        };

        if (idx.kind === "exact") {
          const nv = aCache.num.get(idx.field)![ai];
          const sv = aCache.str.get(idx.field)![ai];
          const nb = nv !== undefined ? idx.byNum.get(nv) : undefined;
          const sb = idx.byStr.get(sv);
          if (nb && sb && nb !== sb) {
            exactGen++;
            for (let j = 0; j < nb.length; j++) {
              const li = nb[j];
              exactSeen[li] = exactGen;
              testLi(li);
            }
            for (let j = 0; j < sb.length; j++) {
              const li = sb[j];
              if (exactSeen[li] !== exactGen) testLi(li);
            }
          } else {
            const list = nb ?? sb;
            if (list) for (let j = 0; j < list.length; j++) testLi(list[j]);
          }
        } else if (idx.kind === "days") {
          const ad = aCache.day.get(idx.field)![ai];
          if (ad === undefined) continue;
          const lo = lowerBound(idx.sortedDays, ad - idx.days);
          const hiVal = ad + idx.days;
          for (let j = lo; j < idx.sortedDays.length && idx.sortedDays[j] <= hiVal; j++) {
            testLi(idx.sortedIdx[j]);
          }
        } else {
          for (let li = 0; li < free.length; li++) testLi(li);
        }
      }
    }
  }

  candidates.sort((x, y) => x.k - y.k || x.d - y.d || cmp(x.idA, y.idA) || cmp(x.idL, y.idL));
  const usedA = new Set<Row>();
  const usedL = new Set<Row>();
  const pairs: Matched["pairs"] = [];
  for (let i = 0; i < candidates.length; i++) {
    const { a, l } = candidates[i];
    if (usedA.has(a) || usedL.has(l)) continue;
    usedA.add(a);
    usedL.add(l);
    pairs.push({ attested: a, logged: l });
  }
  const twiceSet = new Set<Row>();
  for (let i = 0; i < candidates.length; i++) {
    const { a, l } = candidates[i];
    if (!usedL.has(l) && usedA.has(a)) twiceSet.add(l);
  }
  const attestedOnly: Row[] = [];
  for (let i = 0; i < open.length; i++) if (!usedA.has(open[i])) attestedOnly.push(open[i]);
  const loggedOnly: Row[] = [];
  const loggedTwice: Row[] = [];
  for (let i = 0; i < free.length; i++) {
    const l = free[i];
    if (usedL.has(l)) continue;
    if (twiceSet.has(l)) loggedTwice.push(l);
    else loggedOnly.push(l);
  }
  return { pairs, attestedOnly, loggedOnly, loggedTwice };
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function bestPlanned(row: Row, planned: readonly Row[], sets: readonly FieldRules[], rule: MatchRule, exclude?: ReadonlySet<Row>): Row | undefined {
  let best: Row | undefined;
  let bestK = Infinity;
  let bestD = Infinity;
  let bestId = "";
  for (let i = 0; i < planned.length; i++) {
    const r = planned[i];
    if (exclude?.has(r)) continue;
    const k = fitting(row, r, rule);
    if (k === undefined || k > bestK) continue;
    const d = apart(r, row, sets[k]);
    if (k === bestK && d > bestD) continue;
    const id = idOf(r);
    if (k === bestK && d === bestD && best !== undefined && cmp(id, bestId) >= 0) continue;
    best = r;
    bestK = k;
    bestD = d;
    bestId = id;
  }
  return best;
}

/**
 * The planned row a newly logged row settles under `rule`: one not settled yet, by the first of the
 * rule's sets that pairs them, then the nearest in time, ties by id. A percent is of the planned
 * row's number.
 */
export function settledBy(row: Row, rows: readonly Row[], rule: MatchRule): Row | undefined {
  const sets = alternatives(rule);
  const open: Row[] = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (lineOf(r) === "planned" && (r.matched === undefined || r.matched === null || r.matched === "")) open.push(r);
  }
  return bestPlanned(row, open, sets, rule);
}

/**
 * The planned rows that rows newly logged together settle under `rule` (see settledBy), one each:
 * the logged rows taken in the order of their ids, so every device that logs the same rows settles
 * the same planned rows. `rows` are the kind's rows before; each pair is the planned row and the
 * id of the row that settles it.
 */
export function settlements(logged: readonly { id: string; row: Row }[], rows: readonly Row[], rule: MatchRule): { plan: Row; id: string }[] {
  if (!hasRule(rule)) return [];
  const sets = alternatives(rule);
  const openPlanned = rows.filter((r) => lineOf(r) === "planned" && (r.matched === undefined || r.matched === null || r.matched === ""));
  if (!openPlanned.length) return [];
  const taken = new Set<Row>();
  const out: { plan: Row; id: string }[] = [];
  for (const { id, row } of [...logged].sort((a, b) => cmp(a.id, b.id))) {
    const plan = bestPlanned({ ...row, line: undefined }, openPlanned, sets, rule, taken);
    if (!plan || rowIdOf(plan) === undefined) continue;
    taken.add(plan);
    out.push({ plan, id });
  }
  return out;
}

/**
 * A choice a row from a file is accepted with, and where it came from: the planned row it settles,
 * a word its text shares with a logged row's (`from`, as the row from the file writes it), or the person.
 */
export type Chosen = { value: string; how: "planned" | "picked" } | { value: string; how: "guessed"; from: string };

/**
 * What the reconcile card shows: how the kind's imported rows pair, and each one still open with
 * the logged row it pairs with, or, pairing with none, the choices it is accepted with (`set`).
 */
export interface Reconcile {
  counts: { pairs: number; attestedOnly: number; loggedOnly: number; loggedTwice: number };
  open: { row: Row; pair?: Row; set?: Record<string, Chosen> }[];
}

const empty = (v: unknown) => v === undefined || v === null || v === "";

/**
 * The choices each of `only`, imported rows that pair with nothing, is accepted with, for each
 * choice field of the kind it has no value in: the value of the planned row it settles, the
 * planned rows taken one each in the order of `only`, as Accept all settles them; else one guessed
 * from the kind's logged rows, as the add line guesses (see guess.ts). A row with neither has none.
 */
function choicesOf(only: readonly Row[], rows: readonly Row[], fields: Record<string, string | string[]>, rule: MatchRule): Map<Row, Record<string, Chosen>> {
  const out = new Map<Row, Record<string, Chosen>>();
  const all = Object.entries(fields);
  const choices = all.filter(([, type]) => Array.isArray(type));
  if (!choices.length || !only.length) return out;
  const logged: Row[] = [];
  const openPlanned: Row[] = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const line = lineOf(r);
    if (line === "logged") logged.push(r);
    else if (line === "planned" && empty(r.matched)) openPlanned.push(r);
  }
  const guesser = buildGuesser(logged, all);
  const ruled = hasRule(rule) && openPlanned.length > 0;
  const csets = ruled ? compileRuleSets(rule) : [];
  const needCleanLine = csets.some((s) => s.entries.some(([f]) => f === "line"));
  const onlyForMatch = ruled ? (needCleanLine ? only.map((r) => ({ ...r, line: undefined })) : only) : [];
  const oCache = ruled ? buildRowCache(onlyForMatch, csets) : undefined;
  const pCache = ruled ? buildRowCache(openPlanned, csets) : undefined;
  // Per rule-set index over openPlanned (exact hash or sorted day array) for fast best-plan lookup.
  const planIndexes = ruled ? csets.map((set) => {
    const pLen = openPlanned.length;
    if (set.exactField !== undefined) {
      const f = set.exactField;
      const numArr = pCache!.num.get(f)!;
      const strArr = pCache!.str.get(f)!;
      const byNum = new Map<number, number[]>();
      const byStr = new Map<string, number[]>();
      for (let pi = 0; pi < pLen; pi++) {
        const nv = numArr[pi];
        if (nv !== undefined) {
          let list = byNum.get(nv);
          if (!list) byNum.set(nv, (list = []));
          list.push(pi);
        }
        const sv = strArr[pi];
        let slist = byStr.get(sv);
        if (!slist) byStr.set(sv, (slist = []));
        slist.push(pi);
      }
      return { kind: "exact" as const, field: f, byNum, byStr };
    }
    if (set.daysRule !== undefined) {
      const f = set.daysRule.field, maxDays = set.daysRule.days;
      const dayArr = pCache!.day.get(f)!;
      const order: number[] = [];
      for (let pi = 0; pi < pLen; pi++) if (dayArr[pi] !== undefined) order.push(pi);
      order.sort((a, b) => dayArr[a]! - dayArr[b]!);
      const sortedDays = order.map((pi) => dayArr[pi]!);
      return { kind: "day" as const, field: f, maxDays, order, sortedDays };
    }
    return { kind: "scan" as const };
  }) : [];
  const choiceMaps = choices.map(([, type]) => {
    const map = new Map<string, string>();
    for (const o of type as string[]) {
      const s = String(o);
      if (!map.has(s)) map.set(s, o);
    }
    return map;
  });
  const takenIdx = new Uint8Array(openPlanned.length);
  const findBestPlan = (oi: number): Row | undefined => {
    const aRow = onlyForMatch[oi];
    for (let s = 0; s < csets.length; s++) {
      const set = csets[s];
      const idx = planIndexes[s];
      let bestPi = -1;
      let bestGap = Infinity;
      let bestId = "";
      const consider = (pi: number) => {
        if (takenIdx[pi]) return;
        if (!fitsCached(oi, pi, oCache!, pCache!, aRow, openPlanned[pi], set.entries)) return;
        const g = apartCached(oi, pi, oCache!, pCache!, set.daysFields);
        const pid = pCache!.ids[pi];
        if (bestPi < 0 || g < bestGap || (g === bestGap && cmp(pid, bestId) < 0)) {
          bestPi = pi;
          bestGap = g;
          bestId = pid;
        }
      };
      if (idx.kind === "exact") {
        const nv = oCache!.num.get(idx.field)![oi];
        if (nv !== undefined) {
          const list = idx.byNum.get(nv);
          if (list) for (let k = 0; k < list.length; k++) consider(list[k]);
        } else {
          const list = idx.byStr.get(oCache!.str.get(idx.field)![oi]);
          if (list) for (let k = 0; k < list.length; k++) consider(list[k]);
        }
      } else if (idx.kind === "day") {
        const d = oCache!.day.get(idx.field)![oi];
        if (d !== undefined) {
          const lo = lowerBound(idx.sortedDays, d - idx.maxDays);
          const hi = d + idx.maxDays;
          for (let k = lo; k < idx.sortedDays.length && idx.sortedDays[k] <= hi; k++) consider(idx.order[k]);
        }
      } else {
        for (let pi = 0; pi < openPlanned.length; pi++) consider(pi);
      }
      if (bestPi >= 0) {
        takenIdx[bestPi] = 1;
        return openPlanned[bestPi];
      }
    }
    return undefined;
  };
  for (let i = 0; i < only.length; i++) {
    const row = only[i];
    const plan = ruled ? findBestPlan(i) : undefined;
    let set: Record<string, Chosen> | undefined;
    for (let c = 0; c < choices.length; c++) {
      const field = choices[c];
      const [name] = field;
      if (!empty(row[name])) continue;
      const cmap = choiceMaps[c];
      const planned = plan !== undefined ? cmap.get(String(plan[name])) : undefined;
      if (planned !== undefined) {
        (set ??= {})[name] = { value: planned, how: "planned" };
        continue;
      }
      const guessed = guesser.guess(field, row);
      if (guessed) (set ??= {})[name] = { value: cmap.get(guessed.value)!, how: "guessed", from: asWritten(all, row, guessed.from) };
    }
    if (set) out.set(row, set);
  }
  return out;
}

/**
 * The reconcile card of a kind's rows, every line of them, with the choices each row that pairs
 * with nothing is accepted with, by the kind's fields (see choicesOf); undefined while no imported
 * row waits.
 */
export function reconcileOf(rows: readonly Row[], rule: MatchRule, fields: Record<string, string | string[]> = {}): Reconcile | undefined {
  // Rows from a writer of another vault, waiting for it to be accepted, are asked about with that writer, not here.
  const attested: Row[] = [];
  const logged: Row[] = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const line = lineOf(r);
    if (line === "attested" && r.writer === undefined) attested.push(r);
    else if (line === "logged") logged.push(r);
  }
  const m = matchRows(attested, logged, rule);
  const pairOf = new Map<Row, Row>();
  const keyed: { row: Row; t: number; id: string }[] = [];
  for (let i = 0; i < m.pairs.length; i++) {
    const p = m.pairs[i];
    pairOf.set(p.attested, p.logged);
    keyed.push({ row: p.attested, t: wallTime(p.attested.at) ?? 0, id: idOf(p.attested) });
  }
  for (let i = 0; i < m.attestedOnly.length; i++) {
    const row = m.attestedOnly[i];
    keyed.push({ row, t: wallTime(row.at) ?? 0, id: idOf(row) });
  }
  if (!keyed.length) return undefined;
  keyed.sort((a, b) => a.t - b.t || cmp(a.id, b.id));
  const open = keyed.map((k) => k.row);
  const only = open.filter((row) => !pairOf.has(row));
  const sets = choicesOf(only, rows, fields, rule);
  return {
    counts: { pairs: m.pairs.length, attestedOnly: m.attestedOnly.length, loggedOnly: m.loggedOnly.length, loggedTwice: m.loggedTwice.length },
    open: open.map((row) => {
      const pair = pairOf.get(row);
      const set = sets.get(row);
      return pair !== undefined && set !== undefined ? { row, pair, set }
        : pair !== undefined ? { row, pair }
          : set !== undefined ? { row, set }
            : { row };
    }),
  };
}
