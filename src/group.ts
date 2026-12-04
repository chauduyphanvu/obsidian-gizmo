import { aggregate, compileWhere, getPath, sortRows, type Row } from "./data.ts";
import { textOf } from "./text.ts";
import { dateWindow, type Per, periodStart, shiftPeriod, stampParts, wallTime } from "./time.ts";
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

type GroupKeys = Pick<Panel, "group" | "per" | "y" | "columns" | "agg" | "where" | "of" | "stack" | "schema">;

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
  const valueOf = (row: unknown) => {
    const v = getPath(row, by);
    return v === undefined || v === null || v === "" ? NONE : textOf(v);
  };
  const seen = new Set(rows.map(valueOf));
  const choices = Array.isArray(type) ? type.map(String) : [];
  const others = [...seen].filter((v) => v !== NONE && !choices.includes(v)).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  let all = [...choices, ...others, ...(seen.has(NONE) ? [NONE] : [])];
  if (all.length > MAX_PARTS) all = all.filter((v) => seen.has(v));
  if (all.length <= MAX_PARTS) return { parts: all, of: valueOf };
  // The first by name may hold next to nothing, while Other holds nearly all.
  const held = new Map<string, unknown[]>();
  for (const row of rows) {
    const v = valueOf(row);
    if (held.has(v)) held.get(v)!.push(row);
    else held.set(v, [row]);
  }
  const size = new Map(others.map((v) => [v, Math.abs(measure(held.get(v) ?? []))]));
  const room = MAX_PARTS - 1 - all.filter((v) => choices.includes(v)).length;
  const biggest = new Set([...others].sort((a, b) => size.get(b)! - size.get(a)!).slice(0, Math.max(0, room)));
  const shown = new Set(all.filter((v) => choices.includes(v) || biggest.has(v)).slice(0, MAX_PARTS - 1));
  return { parts: [...shown, OTHER], of: (row) => (shown.has(valueOf(row)) ? valueOf(row) : OTHER) };
}

/** The fields a grouped panel totals per group: its y series or table columns, less the key and count. */
export function totalFields(p: Pick<Panel, "group" | "y" | "columns">): string[] {
  const ys = Array.isArray(p.y) ? p.y : p.y ? [p.y] : [];
  return [...new Set([...ys, ...(p.columns ?? [])])].filter((f) => f !== p.group && f !== "count");
}

/** Rows from an object of parallel arrays ({time: [...], temp: [...]}), the shape many APIs return. */
export function rowsFromArrays(data: unknown, fields: string[]): Row[] | undefined {
  const columns = fields.map((f) => getPath(data, f));
  if (!columns.every(Array.isArray)) return undefined;
  const length = Math.max(...columns.map((c) => (c as unknown[]).length));
  return Array.from({ length }, (_, i) => Object.fromEntries(fields.map((f, j) => [f, (columns[j] as unknown[])[i]])));
}

/**
 * Rows from an object whose every key holds an array, all of one length (Open-Meteo's `hourly`,
 * a quote's `close`/`volume`). An object with other keys is one row as it is, so a stray list in
 * it (`tags`, `validRanges`) doesn't turn it into rows of that list.
 */
export function rowsFromEqualArrays(data: unknown): Row[] | undefined {
  if (data === null || typeof data !== "object" || Array.isArray(data)) return undefined;
  const columns = Object.entries(data);
  if (columns.length === 0 || !columns.every(([, c]) => Array.isArray(c))) return undefined;
  const length = (columns[0][1] as unknown[]).length;
  if (columns.some(([, c]) => (c as unknown[]).length !== length)) return undefined;
  return Array.from({ length }, (_, i) => Object.fromEntries(columns.map(([k, c]) => [k, (c as unknown[])[i]])));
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
  const totals = totalFields(p);
  const agg = p.agg ?? "count";
  const of = p.of && compileWhere(p.of, now);
  const by = typeof p.stack === "string" ? p.stack : undefined;
  const sum = (g: unknown[], f: string) => (g.length ? aggregate(g, f, agg, of) ?? null : agg === "sum" ? 0 : null);
  const stack = by === undefined ? undefined : stackParts(rows, by, p.schema?.[by], (g) => (totals.length ? Number(sum(g, totals[0])) || 0 : g.length));
  const groups = new Map<unknown, unknown[]>();
  const add = (key: unknown, row: unknown) => {
    const g = groups.get(key);
    if (g) g.push(row);
    else groups.set(key, [row]);
  };
  for (const row of rows) for (const key of groupKeysOf(row, p)) add(key, row);
  const total = (g: unknown[]): Row => {
    const out: Row = { count: g.length };
    for (const f of totals) out[f] = sum(g, f);
    for (const part of stack?.parts ?? []) {
      const own = g.filter((row) => stack!.of(row) === part);
      out[partColumn(by!, part)] = totals.length ? sum(own, totals[0]) : own.length;
    }
    return out;
  };
  if (!p.per) {
    return sortRows([...groups].map(([key, g]) => ({ [field]: key, ...total(g) })), field) as Row[];
  }
  const keys = periodKeys([...groups.keys()] as number[], p.per, p.where?.[field], now);
  return keys.map((k) => ({ [field]: stampParts(new Date(k)).date, ...total(groups.get(k) ?? []) }));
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
  const seen = new Set<number>();
  for (const row of rows) {
    const t = wallTime(getPath(row, field));
    if (t === undefined) continue;
    const start = periodStart(t, per);
    if (start <= current) seen.add(start);
  }
  let at = seen.has(current) ? current : shiftPeriod(current, per, -1);
  let n = 0;
  for (;;) {
    const skipped = awayPeriod(away, at, shiftPeriod(at, per, 1));
    if (!skipped && !seen.has(at)) return n;
    if (!skipped) n++;
    at = shiftPeriod(at, per, -1);
  }
}
