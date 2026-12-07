import { textOf } from "./text.ts";
import { parseFeed } from "./sources/feed.ts";
import { parseICS } from "./sources/ics.ts";
import { isOFX, parseOFX } from "./sources/ofx.ts";
import type { Panel } from "./spec.ts";
import { dateWindow, inWindow, shownStamp, toTime } from "./time.ts";

export const AGGS = ["count", "sum", "avg", "min", "max", "first", "last", "streak", "share"] as const;
export type Agg = (typeof AGGS)[number];

export type Row = Record<string, unknown>;

/**
 * A shallow copy of a row, symbol-keyed properties included (enumerable or not), since a row's
 * identity may ride on one through the pipeline.
 */
export function copyRow(row: Row): Row {
  const out: Row = { ...row };
  for (const s of Object.getOwnPropertySymbols(row)) Object.defineProperty(out, s, Object.getOwnPropertyDescriptor(row, s)!);
  return out;
}

const INT_PART = /^-?\d+$/;

/** Pre-compiles a dotted path getter so hot loops never re-split or re-regex per row. */
export function compilePath(path: string | undefined): (data: unknown) => unknown {
  if (!path) return (data) => data;
  if (!path.includes(".")) {
    const idx = INT_PART.test(path) ? Number(path) : undefined;
    if (idx !== undefined) {
      return (data) => {
        if (data === null || data === undefined) return undefined;
        if (Array.isArray(data)) return (data as unknown[])[idx < 0 ? data.length + idx : idx];
        return typeof data === "object" ? (data as Row)[path] : undefined;
      };
    }
    return (data) => (data !== null && typeof data === "object" && !Array.isArray(data) ? (data as Row)[path] : undefined);
  }
  const parts = path.split(".");
  const indices = parts.map((p) => (INT_PART.test(p) ? Number(p) : undefined));
  return (data) => {
    if (data !== null && typeof data === "object" && !Array.isArray(data) && Object.hasOwn(data, path)) {
      return (data as Row)[path];
    }
    let cur: unknown = data;
    for (let j = 0; j < parts.length; j++) {
      if (cur === null || cur === undefined) return undefined;
      const idx = indices[j];
      if (idx !== undefined && Array.isArray(cur)) {
        cur = cur[idx < 0 ? cur.length + idx : idx];
      } else if (typeof cur === "object") {
        cur = (cur as Row)[parts[j]];
      } else {
        return undefined;
      }
    }
    return cur;
  };
}

export function getPath(data: unknown, path: string | undefined): unknown {
  if (!path) return data;
  // A key that itself contains dots ("Adj. Close", or a total stored under its field's path) wins.
  if (data !== null && typeof data === "object" && !Array.isArray(data) && Object.hasOwn(data, path)) {
    return (data as Row)[path];
  }
  if (!path.includes(".")) {
    if (Array.isArray(data) && INT_PART.test(path)) {
      const i = Number(path);
      return data[i < 0 ? data.length + i : i];
    }
    return data !== null && typeof data === "object" ? (data as Row)[path] : undefined;
  }
  let cur: unknown = data;
  const parts = path.split(".");
  for (let j = 0; j < parts.length; j++) {
    if (cur === null || cur === undefined) return undefined;
    const part = parts[j];
    if (Array.isArray(cur) && INT_PART.test(part)) {
      const i = Number(part);
      cur = cur[i < 0 ? cur.length + i : i];
    } else if (typeof cur === "object") {
      cur = (cur as Row)[part];
    } else {
      return undefined;
    }
  }
  return cur;
}

export function toNumber(v: unknown): number | undefined {
  if (typeof v === "number") return Number.isFinite(v) ? v : undefined;
  if (typeof v === "string") {
    const len = v.length;
    if (len === 0) return undefined;
    const trimmed = v.charCodeAt(0) <= 32 || v.charCodeAt(len - 1) <= 32 ? v.trim() : v;
    if (trimmed.length === 0) return undefined;
    const n = Number(trimmed.includes(",") ? trimmed.replace(/,/g, "") : trimmed);
    return Number.isFinite(n) ? n : undefined;
  }
  if (typeof v === "boolean") return v ? 1 : 0;
  return undefined;
}

/** Milliseconds in `30s`, `5m`, `1h`, `1d`; a bare number is minutes. */
export function parseDuration(value: unknown): number | undefined {
  if (typeof value === "number") return value * 60_000;
  if (typeof value !== "string") return undefined;
  const m = value.trim().match(/^(\d+(?:\.\d+)?)\s*(s|m|h|d)$/i);
  if (!m) return undefined;
  const unit = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2].toLowerCase() as "s"];
  return Number(m[1]) * unit;
}

export interface Point { x: unknown; y: number }

/** Builds chart points from either parallel arrays (x and y paths) or rows (x and y fields). */
export function seriesOf(data: unknown, x: string, y: string): Point[] {
  const xs = getPath(data, x);
  const ys = getPath(data, y);
  const out: Point[] = [];
  if (Array.isArray(xs) && Array.isArray(ys)) {
    for (let i = 0; i < xs.length; i++) {
      const n = toNumber(ys[i]);
      if (n !== undefined) out.push({ x: xs[i], y: n });
    }
  } else if (Array.isArray(data)) {
    const getX = compilePath(x);
    const getY = compilePath(y);
    for (let i = 0; i < data.length; i++) {
      const row: unknown = data[i];
      const n = toNumber(getY(row));
      if (n !== undefined) out.push({ x: getX(row), y: n });
    }
  }
  return out;
}

type Test = (value: unknown) => boolean;

/** Turns one `where` condition into a test, parsing its date window or comparison once. */
function compileCondition(cond: string | number | boolean, now: Date): Test {
  if (typeof cond !== "string") {
    const text = String(cond);
    return (v) => v === cond || String(v) === text;
  }
  const window = dateWindow(cond, now);
  if (window) {
    const c = cond.trim().toLowerCase();
    return inWindow(window, c === "past" || c === "upcoming");
  }
  const range = cond.match(/^\s*between\s+(.+?)\s+and\s+(.+?)\s*$/i);
  const [lo, hi] = range ? [range[1], range[2]].map((x) => toNumber(x) ?? toTime(x)) : [];
  // Ends that aren't numbers or dates ("between friends and family") leave the text to match as it is.
  if (range && lo !== undefined && hi !== undefined) {
    // A last day given as a date takes in the whole day, as date windows do.
    const dayOnly = /^\d{4}-\d{2}-\d{2}$/.test(range[2].trim());
    const end = dayOnly ? new Date(new Date(hi).getFullYear(), new Date(hi).getMonth(), new Date(hi).getDate() + 1).getTime() : hi;
    return (v) => {
      const a = toNumber(v) ?? toTime(v);
      return a !== undefined && a >= lo && (dayOnly ? a < end : a <= end);
    };
  }
  const m = cond.match(/^\s*(>=|<=|!=|>|<)\s*(.+)$/);
  if (m) {
    const [, op, rhs] = m;
    if (op === "!=") return (v) => textOf(v ?? "") !== rhs;
    const b = toNumber(rhs) ?? toTime(rhs);
    if (b === undefined) return () => false;
    const holds = op === ">" ? (a: number) => a > b
      : op === "<" ? (a: number) => a < b
      : op === ">=" ? (a: number) => a >= b
      : (a: number) => a <= b;
    return (v) => {
      const a = toNumber(v) ?? toTime(v);
      return a !== undefined && holds(a);
    };
  }
  return (v) => (Array.isArray(v) ? v.some((x) => textOf(x) === cond) : textOf(v ?? "") === cond);
}

export function matches(value: unknown, cond: string | number | boolean, now: Date): boolean {
  return compileCondition(cond, now)(value);
}

export function compileWhere(where: NonNullable<Panel["where"]>, now: Date): (row: unknown) => boolean {
  const entries = Object.entries(where);
  if (entries.length === 1) {
    const get0 = compilePath(entries[0][0]);
    const test0 = compileCondition(entries[0][1], now);
    return (row) => test0(get0(row));
  }
  const getters = entries.map(([path]) => compilePath(path));
  const tests = entries.map(([, cond]) => compileCondition(cond, now));
  return (row) => {
    for (let i = 0; i < tests.length; i++) {
      if (!tests[i](getters[i](row))) return false;
    }
    return true;
  };
}

export function filterRows(rows: unknown[], where: Panel["where"], now: Date): unknown[] {
  return where ? rows.filter(compileWhere(where, now)) : rows;
}

export function sortKey(v: unknown): number | string {
  return toTime(v) ?? toNumber(v) ?? (v === undefined || v === null ? "" : textOf(v).toLowerCase());
}

/** Sorts on keys worked out once per row, not once per comparison. */
export function sortRows(rows: unknown[], sort: string | undefined): unknown[] {
  if (!sort) return rows;
  const desc = sort.startsWith("-");
  const get = compilePath(desc ? sort.slice(1) : sort);
  const n = rows.length;
  const keyed = new Array<{ row: unknown; key: number | string }>(n);
  for (let i = 0; i < n; i++) {
    const row = rows[i];
    keyed[i] = { row, key: sortKey(get(row)) };
  }
  keyed.sort((a, b) => {
    const cmp = a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
    return desc ? -cmp : cmp;
  });
  const out = new Array<unknown>(n);
  for (let i = 0; i < n; i++) out[i] = keyed[i].row;
  return out;
}

/**
 * One value from rows: `share` is the fraction of them that `of` keeps (none of nothing). A sum of
 * no rows is 0, but rows that all lack the field have no sum: that is more likely a typo than a zero.
 */
export function aggregate(rows: unknown[], field: string | undefined, agg: Agg, of?: (row: unknown) => boolean): unknown {
  const n = rows.length;
  if (agg === "count") return n;
  if (agg === "sum" && n === 0) return 0;
  if (agg === "share") {
    if (n === 0) return undefined;
    if (!of) return 0;
    let hits = 0;
    for (let i = 0; i < n; i++) if (of(rows[i])) hits++;
    return hits / n;
  }
  if (n === 0) return undefined;
  if (agg === "first") return getPath(rows[0], field);
  if (agg === "last") return getPath(rows[n - 1], field);
  const get = compilePath(field);
  if (agg === "sum" || agg === "avg") {
    let total = 0, count = 0;
    for (let i = 0; i < n; i++) {
      const v = toNumber(get(rows[i]));
      if (v !== undefined) { total += v; count++; }
    }
    return count === 0 ? undefined : agg === "sum" ? total : total / count;
  }
  let best = agg === "min" ? Infinity : -Infinity;
  let found = false;
  for (let i = 0; i < n; i++) {
    const v = toNumber(get(rows[i]));
    if (v !== undefined) {
      found = true;
      if (agg === "min" ? v < best : v > best) best = v;
    }
  }
  return found ? best : undefined;
}

/** Min and max without spreading, which overflows the call stack on very long arrays. */
export function extent(nums: number[]): [number, number] {
  let min = Infinity, max = -Infinity;
  for (const n of nums) {
    if (n < min) min = n;
    if (n > max) max = n;
  }
  return [min, max];
}

/** The single value a number or progress panel shows. */
export function valueOf(p: Panel, data: unknown, now: Date): unknown {
  if (Array.isArray(data)) return aggregate(data, p.field, typeof p.agg === "string" ? p.agg : p.field ? "last" : "count", p.of && compileWhere(p.of, now));
  if (data !== null && typeof data === "object") return p.field ? getPath(data, p.field) : undefined;
  return data;
}

const numberFormats = new Map<string, Intl.NumberFormat>();

/**
 * `n.toLocaleString(undefined, …)` with that many decimals: the same text, but the formatter is made
 * once per set of options, since toLocaleString makes a new one on every call.
 */
export function localeNumber(n: number, decimals: number, group: boolean): string {
  const key = `${decimals}|${group}`;
  let format = numberFormats.get(key);
  if (!format) {
    // A value that rounds to zero has no sign: -0.3 with no decimals is 0, not -0.
    format = new Intl.NumberFormat(undefined, { minimumFractionDigits: decimals, maximumFractionDigits: decimals, useGrouping: group, signDisplay: "negative" });
    numberFormats.set(key, format);
  }
  return format.format(n);
}

/** A value as text. Numbers get thousands separators unless `group` is false (inside a sentence, a year stays 1965). */
export function formatValue(v: unknown, decimals?: number, group = true): string {
  if (v === undefined || v === null) return "—";
  const n = typeof v === "number" ? v : undefined;
  if (n !== undefined) {
    const d = decimals ?? (Number.isInteger(n) ? 0 : Math.abs(n) >= 100 ? 0 : Math.abs(n) >= 1 ? 1 : 2);
    return localeNumber(n, d, group);
  }
  if (Array.isArray(v)) return v.map((x) => formatValue(x, decimals, group)).join(", ");
  if (typeof v === "object") return JSON.stringify(v);
  return typeof v === "string" ? shownStamp(v) : textOf(v);
}

/** The names a template's {placeholders} read, by their first part ({row.amount} reads row). */
export function namesInTemplate(template: string): string[] {
  return [...new Set([...template.matchAll(/\{([^{}]+)\}/g)].map((m) => m[1].trim().split(".")[0]))];
}

/** Fills {path} placeholders from ctx, each value shown by `show`. Unknown paths become empty strings. */
export function fillWith(template: string, ctx: unknown, show: (path: string, value: unknown) => string): string {
  return template.replace(/\{([^{}]+)\}/g, (_, raw: string) => {
    const path = raw.trim();
    const v = getPath(ctx, path);
    return v === undefined || v === null ? "" : show(path, v);
  });
}

/** Fills {path} placeholders from ctx. Numbers stay free of thousands separators. */
export function fillTemplate(template: string, ctx: unknown, decimals?: number): string {
  return fillWith(template, ctx, (_, v) => formatValue(v, decimals, false));
}

export function parseCSV(text: string): Row[] {
  const len = text.length;
  if (len === 0) return [];
  const lines: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let hasContent = false;
  let segStart = 0;

  for (let i = 0; i < len; i++) {
    const code = text.charCodeAt(i);
    if (quoted) {
      if (code === 34) { // '"'
        if (i > segStart) field += text.slice(segStart, i);
        if (i + 1 < len && text.charCodeAt(i + 1) === 34) {
          field += '"';
          i++;
          segStart = i + 1;
        } else {
          quoted = false;
          segStart = i + 1;
        }
      }
    } else if (code === 34) { // '"'
      if (i > segStart) field += text.slice(segStart, i);
      quoted = true;
      segStart = i + 1;
    } else if (code === 44) { // ','
      const val = field.length === 0 ? text.slice(segStart, i) : field + text.slice(segStart, i);
      if (val.length !== 0) hasContent = true;
      row.push(val);
      field = "";
      segStart = i + 1;
    } else if (code === 10 || code === 13) { // '\n' | '\r'
      const val = field.length === 0 ? text.slice(segStart, i) : field + text.slice(segStart, i);
      if (val.length !== 0) hasContent = true;
      row.push(val);
      field = "";
      if (hasContent) lines.push(row);
      row = [];
      hasContent = false;
      if (code === 13 && i + 1 < len && text.charCodeAt(i + 1) === 10) i++;
      segStart = i + 1;
    }
  }
  const tail = field.length === 0 ? text.slice(segStart) : field + text.slice(segStart);
  if (tail.length !== 0) hasContent = true;
  row.push(tail);
  if (hasContent) lines.push(row);

  if (lines.length === 0) return [];
  const rawHeader = lines[0];
  const cols = rawHeader.length;
  const header = new Array<string>(cols);
  for (let c = 0; c < cols; c++) header[c] = rawHeader[c].trim();

  const out = new Array<Row>(lines.length - 1);
  for (let r = 1; r < lines.length; r++) {
    const cells = lines[r];
    const obj: Row = {};
    for (let c = 0; c < cols; c++) {
      const raw = cells[c] ?? "";
      const n = toNumber(raw);
      obj[header[c]] = n ?? raw;
    }
    out[r - 1] = obj;
  }
  return out;
}

/** The XML declaration, other processing instructions, comments and a doctype that may come before a feed's root. */
const PROLOG = /\s*(?:<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<!DOCTYPE[^>]*>)/iy;

function isFeed(text: string): boolean {
  let at = 0;
  for (;;) {
    PROLOG.lastIndex = at;
    const m = PROLOG.exec(text);
    if (!m) break;
    at += m[0].length;
  }
  return /^\s*<(?:rss|feed|rdf:RDF)[\s>]/i.test(text.slice(at, at + 200));
}

/** Whether text has a line break and a comma before it. Found by searching, not a regex, which took minutes on a long line. */
function firstLineHasComma(text: string): boolean {
  const nl = text.indexOf("\n");
  return nl !== -1 && text.lastIndexOf(",", nl) !== -1;
}

/**
 * Parses an API response body: a calendar, a feed or a bank's OFX file into rows, else JSON, then
 * CSV, else the raw text. `now` is the moment a calendar's repeating events are expanded around.
 */
export function parseBody(text: string, contentType: string, now: Date): unknown {
  const trimmed = text.trimStart();
  if (trimmed.startsWith("BEGIN:VCALENDAR") || (contentType.includes("calendar") && !contentType.includes("json"))) {
    return parseICS(text, now);
  }
  if (contentType.includes("ofx") || isOFX(trimmed)) return parseOFX(text);
  if (trimmed.startsWith("<") && isFeed(trimmed)) return parseFeed(text);
  if (contentType.includes("json") || trimmed.startsWith("{") || trimmed.startsWith("[")) {
    return JSON.parse(text);
  }
  if (contentType.includes("csv") || firstLineHasComma(trimmed)) return parseCSV(text);
  return text;
}

export function rowsOf(data: unknown): Row[] {
  if (Array.isArray(data)) return data.map((r) => (r !== null && typeof r === "object" ? (r as Row) : { value: r }));
  if (data !== null && typeof data === "object") return [data as Row];
  return data === undefined ? [] : [{ value: data }];
}
