import { aggregate, compilePath, compileWhere, getPath, sortRows, type Agg, type Row } from "./data.ts";
import { textOf } from "./text.ts";
import { dateWindow, type Per, periodStart, shiftPeriod, stampDate, wallTime } from "./time.ts";
import type { Panel } from "./spec.ts";
import { awayPeriod, type Span } from "./away.ts";

/** The key for rows whose group field is empty. */
export const NONE = "(none)";
/** The part of a bar stacked by a field that holds the parts past those the palette has colours for. */
export const OTHER = "(other)";
/** Beyond this many periods, empty ones aren't filled in. */
const FILL_LIMIT = 2000;
/** Most parts a bar stacked by a field is split into: the chart palette's colours, "Other" included. */
const MAX_PARTS = 6;

type GroupKeys = Pick<Panel, "group" | "per" | "y" | "columns" | "agg" | "where" | "of" | "stack" | "schema" | "compare">;

/** The column of a grouped row that holds one part of a bar stacked by the field `by`. */
export const partColumn = (by: string, part: string) => `${by}.${part}`;

/**
 * The parts the rows of a bar stacked by the field `by` split into: every choice of the field, in
 * its order, so a part keeps its colour whatever the rows hold; then any other value the rows hold,
 * sorted; then NONE for rows with none. Past what the palette shows, the choices no row holds go
 * first; then the choices the rows hold keep their places, the room left goes to the other values
 * that `measure` most (the panel's total of their rows), and the rest fold into OTHER. Gives each
 * row's part too.
 */
function stackParts(rows: unknown[], by: string, type: string | string[] | undefined, measure: (rows: unknown[]) => number): { parts: string[]; of(row: unknown): string } {
  const getBy = compilePath(by);
  const valueOf = (row: unknown) => {
    const v = getBy(row);
    return v === undefined || v === null || v === "" ? NONE : textOf(v);
  };
  const seen = new Set<string>();
  for (let i = 0; i < rows.length; i++) seen.add(valueOf(rows[i]));
  const choices = Array.isArray(type) ? type.map(String) : [];
  const choiceSet = new Set(choices);
  const others: string[] = [];
  for (const v of seen) if (v !== NONE && !choiceSet.has(v)) others.push(v);
  others.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  let all = [...choices, ...others, ...(seen.has(NONE) ? [NONE] : [])];
  if (all.length > MAX_PARTS) all = all.filter((v) => seen.has(v));
  if (all.length <= MAX_PARTS) return { parts: all, of: valueOf };
  // The first by name may hold next to nothing, while Other holds nearly all.
  const held = new Map<string, unknown[]>();
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const v = valueOf(row);
    let bucket = held.get(v);
    if (!bucket) held.set(v, (bucket = []));
    bucket.push(row);
  }
  const size = new Map<string, number>();
  for (let i = 0; i < others.length; i++) {
    const v = others[i];
    size.set(v, Math.abs(measure(held.get(v) ?? [])));
  }
  let choiceCount = 0;
  for (let i = 0; i < all.length; i++) if (choiceSet.has(all[i])) choiceCount++;
  const room = MAX_PARTS - 1 - choiceCount;
  const biggest = new Set([...others].sort((a, b) => size.get(b)! - size.get(a)!).slice(0, Math.max(0, room)));
  const shown = new Set(all.filter((v) => choiceSet.has(v) || biggest.has(v)).slice(0, MAX_PARTS - 1));
  return {
    parts: [...shown, OTHER],
    of(row: unknown) {
      const v = valueOf(row);
      return shown.has(v) ? v : OTHER;
    },
  };
}

/** The aggregates a column of an `agg` set can be: a share stays a panel's one agg, and a streak counts periods, not rows. */
export const COLUMN_AGGS: readonly Agg[] = ["count", "sum", "avg", "min", "max", "first", "last"];

/** One column of an `agg` set: its name, the aggregate as typed, and the field it reads (none for a count). */
export interface AggColumn {
  name: string;
  agg: string;
  field?: string;
}

/** The columns an `agg` set makes, in the order typed, each read from `avg value` or `count`; undefined for one agg. */
export function aggColumns(p: Pick<Panel, "agg">): AggColumn[] | undefined {
  if (typeof p.agg !== "object") return undefined;
  return Object.entries(p.agg).map(([name, text]) => {
    const [, agg, field] = /^(\S*)\s*(.*)$/.exec(text.trim())!;
    return field ? { name, agg, field } : { name, agg };
  });
}

/** The columns a compare panel adds to each group: its figure over the window before, and how far it moved since. */
export const COMPARED = ["before", "change"];

/**
 * The columns a grouped panel totals per group, less the key and count: those its `agg` set names,
 * else its y series or table columns (less the two a compare panel adds, which no row holds).
 */
export function totalFields(p: Pick<Panel, "group" | "y" | "columns" | "agg" | "compare">): string[] {
  const set = aggColumns(p);
  if (set) return set.map((c) => c.name);
  const ys = Array.isArray(p.y) ? p.y : p.y ? [p.y] : [];
  return [...new Set([...ys, ...(p.columns ?? [])])].filter((f) => f !== p.group && f !== "count" && !(p.compare && COMPARED.includes(f)));
}

/** The fields of its rows a grouped panel reads to total them: those its `agg` set's columns name, else its totals. */
export function fieldsTotalled(p: Pick<Panel, "group" | "y" | "columns" | "agg" | "compare">): string[] {
  const set = aggColumns(p);
  return set ? [...new Set(set.flatMap((c) => (c.field === undefined ? [] : [c.field])))] : totalFields(p);
}

/** Rows from an object of parallel arrays ({time: [...], temp: [...]}), the shape many APIs return. */
export function rowsFromArrays(data: unknown, fields: string[]): Row[] | undefined {
  const cols: unknown[][] = [];
  let length = 0;
  for (let j = 0; j < fields.length; j++) {
    const c = getPath(data, fields[j]);
    if (!Array.isArray(c)) return undefined;
    cols.push(c);
    if (c.length > length) length = c.length;
  }
  const out = new Array<Row>(length);
  for (let i = 0; i < length; i++) {
    const row: Row = {};
    for (let j = 0; j < fields.length; j++) row[fields[j]] = cols[j][i];
    out[i] = row;
  }
  return out;
}

/**
 * Rows from an object whose every key holds an array, all of one length (Open-Meteo's `hourly`,
 * a quote's `close`/`volume`). An object with other keys is one row as it is, so a stray list in
 * it (`tags`, `validRanges`) doesn't turn it into rows of that list.
 */
export function rowsFromEqualArrays(data: unknown): Row[] | undefined {
  if (data === null || typeof data !== "object" || Array.isArray(data)) return undefined;
  const entries = Object.entries(data);
  if (entries.length === 0) return undefined;
  const keys = new Array<string>(entries.length);
  const cols = new Array<unknown[]>(entries.length);
  let length = -1;
  for (let j = 0; j < entries.length; j++) {
    const c: unknown = entries[j][1];
    if (!Array.isArray(c)) return undefined;
    if (length < 0) length = c.length;
    else if (c.length !== length) return undefined;
    keys[j] = entries[j][0];
    cols[j] = c;
  }
  const out = new Array<Row>(length);
  for (let i = 0; i < length; i++) {
    const row: Row = {};
    for (let j = 0; j < keys.length; j++) row[keys[j]] = cols[j][i];
    out[i] = row;
  }
  return out;
}

/**
 * The keys of the groups a row goes in: for `per`, the start of the period its date falls in (none
 * without a date); each item of a list; else its value, NONE for none.
 */
export function groupKeysOf(row: unknown, p: Pick<Panel, "group" | "per">): unknown[] {
  const v = getPath(row, p.group);
  if (p.per) {
    // The day, week or month it was lived in, wherever it was saved.
    const t = wallTime(v);
    return t === undefined ? [] : [periodStart(t, p.per)];
  }
  return Array.isArray(v) ? (v as unknown[]).map((item) => item ?? NONE) : [v ?? NONE];
}

/**
 * One row per group: { <group>: key, count, <each total field>: agg of its values }. With `per`, the
 * key is the period's first day (YYYY-MM-DD) and empty periods are filled in between the first and
 * last period with rows, or across the whole window when `where` bounds the date field. Stacked
 * by a field, each row also holds each part's total (or count) under its partColumn.
 */
export function groupRows(rows: unknown[], p: GroupKeys, now: Date): Row[] {
  const field = p.group!;
  const getGroup = compilePath(field);
  const set = aggColumns(p);
  const totals = totalFields(p);
  const agg = typeof p.agg === "string" ? p.agg : "count";
  const of = p.of && compileWhere(p.of, now);
  const by = typeof p.stack === "string" ? p.stack : undefined;
  const sum = (g: unknown[], f: string) => (g.length ? aggregate(g, f, agg, of) ?? null : agg === "sum" ? 0 : null);
  // Each column of an agg set totals its own field its own way; empty, a count or a sum is 0 and the rest have no value.
  const total = set
    ? (g: unknown[], j: number) => {
      const c = set[j];
      return g.length ? aggregate(g, c.field, c.agg as Agg) ?? null : c.agg === "sum" || c.agg === "count" ? 0 : null;
    }
    : (g: unknown[], j: number) => sum(g, totals[j]);
  const stack = by === undefined ? undefined : stackParts(rows, by, p.schema?.[by], (g) => (totals.length ? Number(sum(g, totals[0])) || 0 : g.length));
  const partCols = stack ? stack.parts.map((part) => partColumn(by!, part)) : undefined;
  const groups = new Map<unknown, unknown[]>();
  const add = (key: unknown, row: unknown) => {
    let g = groups.get(key);
    if (!g) groups.set(key, (g = []));
    g.push(row);
  };
  const per = p.per;
  if (per) {
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const t = wallTime(getGroup(row));
      if (t !== undefined) add(periodStart(t, per), row);
    }
  } else {
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const v = getGroup(row);
      if (Array.isArray(v)) {
        for (let j = 0; j < v.length; j++) add(v[j] ?? NONE, row);
      } else {
        add(v ?? NONE, row);
      }
    }
  }
  const fillGroup = (keyVal: unknown, g: unknown[]): Row => {
    const out: Row = { [field]: keyVal, count: g.length };
    for (let j = 0; j < totals.length; j++) out[totals[j]] = total(g, j);
    if (stack && partCols) {
      if (g.length === 0) {
        const emptyVal = totals.length ? (agg === "sum" ? 0 : null) : 0;
        for (let j = 0; j < partCols.length; j++) out[partCols[j]] = emptyVal;
      } else {
        const buckets = new Map<string, unknown[]>();
        for (let i = 0; i < g.length; i++) {
          const row = g[i];
          const part = stack.of(row);
          let b = buckets.get(part);
          if (!b) buckets.set(part, (b = []));
          b.push(row);
        }
        for (let j = 0; j < stack.parts.length; j++) {
          const own = buckets.get(stack.parts[j]);
          out[partCols[j]] = totals.length ? (own ? sum(own, totals[0]) : (agg === "sum" ? 0 : null)) : (own ? own.length : 0);
        }
      }
    }
    return out;
  };
  if (!per) {
    const list: Row[] = [];
    for (const [key, g] of groups) list.push(fillGroup(key, g));
    return sortRows(list, field) as Row[];
  }
  const keys = periodKeys([...groups.keys()] as number[], per, p.where?.[field], now);
  const out = new Array<Row>(keys.length);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    out[i] = fillGroup(stampDate(new Date(k)), groups.get(k) ?? []);
  }
  return out;
}

function periodKeys(found: number[], per: Per, cond: unknown, now: Date): number[] {
  const window = typeof cond === "string" ? dateWindow(cond, now) : undefined;
  const bounded = window && Number.isFinite(window[0]) && Number.isFinite(window[1]);
  const sorted = [...found].sort((a, b) => a - b);
  if (!bounded && sorted.length === 0) return [];
  const from = bounded ? periodStart(window[0], per) : sorted[0];
  const to = bounded ? periodStart(window[1] - 1, per) : sorted[sorted.length - 1];
  const keys: number[] = [];
  for (let k = from; k <= to; k = shiftPeriod(k, per, 1)) {
    if (keys.length === FILL_LIMIT) return sorted;
    keys.push(k);
  }
  return keys;
}

/**
 * Consecutive periods with at least one row, ending with the current period; if nothing is in the
 * current period yet, the run may end with the one before (not having done it yet today doesn't
 * break the streak). Rows in the future don't count. A period that overlaps the away days is
 * skipped: it neither adds to the run nor breaks it.
 */
export function streak(rows: unknown[], field: string, per: Per, now: Date, away: readonly Span[] = []): number {
  const current = periodStart(now.getTime(), per);
  const get = compilePath(field);
  const seen = new Set<number>();
  for (let i = 0; i < rows.length; i++) {
    const t = wallTime(get(rows[i]));
    if (t === undefined) continue;
    const start = periodStart(t, per);
    if (start <= current) seen.add(start);
  }
  let at = seen.has(current) ? current : shiftPeriod(current, per, -1);
  const hasAway = away.length > 0;
  let next = hasAway ? shiftPeriod(at, per, 1) : 0;
  let n = 0;
  for (;;) {
    const skipped = hasAway && awayPeriod(away, at, next);
    if (!skipped && !seen.has(at)) return n;
    if (!skipped) n++;
    next = at;
    at = shiftPeriod(at, per, -1);
  }
}
