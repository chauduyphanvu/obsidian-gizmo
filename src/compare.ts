import { compilePath, sortRows, toNumber, type Row } from "./data.ts";
import { groupRows, totalFields } from "./group.ts";
import { dateWindow, daysInMonth, periodStart, shiftPeriod, stampDate, wallTime } from "./time.ts";
import type { Panel } from "./spec.ts";

const DAY = 86_400_000;

/** How a window steps back to the one before it: by `n` calendar months, whole weeks or days. */
export interface Step {
  per: "month" | "week" | "day";
  n: number;
}

/** The date condition a `compare` panel measures, and the window just before it. Times are [from, to). */
export interface Windows {
  field: string;
  current: [number, number];
  previous: [number, number];
  step: Step;
}

/**
 * The step to the window before: whole months or years step back by calendar months, whole weeks
 * by weeks, anything else by days, so `this month` compares with last month whatever their lengths.
 */
function stepOf(from: number, to: number): Step {
  const [a, b] = [new Date(from), new Date(to)];
  if (periodStart(from, "month") === from && periodStart(to, "month") === to) {
    return { per: "month", n: (b.getFullYear() - a.getFullYear()) * 12 + b.getMonth() - a.getMonth() };
  }
  const weeks = Math.round((to - from) / (7 * DAY));
  if (weeks > 0 && periodStart(from, "week") === from && shiftPeriod(from, "week", weeks) === to) return { per: "week", n: weeks };
  return { per: "day", n: Math.max(1, Math.round((to - from) / DAY)) };
}

/**
 * The same clock one step back: that many days or weeks before, or months before on the same day of
 * the month, kept to the last day of a shorter month (Mar 31 steps back to Feb 28 or 29).
 */
function stepBack(t: number, { per, n }: Step): number {
  const d = new Date(t);
  const [y, m, day] = [d.getFullYear(), d.getMonth(), d.getDate()];
  const clock = [d.getHours(), d.getMinutes(), d.getSeconds(), d.getMilliseconds()] as const;
  if (per === "month") return new Date(y, m - n, Math.min(day, daysInMonth(y, m - n)), ...clock).getTime();
  return new Date(y, m, day - (per === "week" ? 7 : 1) * n, ...clock).getTime();
}

/**
 * The first `where` condition that is a date window with both ends (`this week`, `last 7 days`), if
 * any, and the window before it. A window still running at `now` is compared like with like: the
 * window before ends as far into itself as now is into this one, so the 20th of a month is set
 * against the 1st to the 20th of the last, not all of it. A look ahead (`next 3 days`) holds what is
 * coming rather than what has happened, so it is compared whole.
 */
export function compareWindows(where: Panel["where"], now: Date): Windows | undefined {
  const t = now.getTime();
  for (const [field, cond] of Object.entries(where ?? {})) {
    if (typeof cond !== "string") continue;
    const window = dateWindow(cond, now);
    if (window && Number.isFinite(window[0]) && Number.isFinite(window[1])) {
      const step = stepOf(window[0], window[1]);
      const running = window[0] <= t && t < window[1] && !/^next /.test(cond.trim().toLowerCase());
      return { field, current: window, previous: [stepBack(window[0], step), running ? stepBack(t, step) : window[0]], step };
    }
  }
  return undefined;
}

/**
 * The `where` a `compare` panel loads with: its window condition opened up to everything since the
 * previous window began, so one load holds both. The panel's view tells the windows apart again
 * with splitByWindow.
 */
export function widenForCompare(where: NonNullable<Panel["where"]>, compare: string | undefined, now: Date): NonNullable<Panel["where"]> {
  const windows = compare ? compareWindows(where, now) : undefined;
  return windows ? { ...where, [windows.field]: `>= ${stampDate(new Date(windows.previous[0]))}` } : where;
}

/** Whether a panel sets each of its groups against the window before: a table or bar with `group` and `compare`. */
export function comparesGroups(p: Pick<Panel, "compare" | "group"> & { view?: string }): boolean {
  return p.compare !== undefined && p.group !== undefined && (p.view === "table" || p.view === "bar");
}

/**
 * A compare panel's rows split into the current window and the one before it. Without `compare`, a
 * window in `where`, or a list of rows, the data is the current rows as they are and there is no
 * previous; a table's or bar's groups are its rows as they are, each with its figure before already.
 * Anything that reads a number panel's value outside its view should read `current`.
 */
export function splitByWindow(p: Pick<Panel, "where" | "compare" | "group"> & { view?: string }, data: unknown, now: Date): { current: unknown; previous?: unknown[] } {
  const windows = p.compare && !comparesGroups(p) && Array.isArray(data) ? compareWindows(p.where, now) : undefined;
  if (!windows || !Array.isArray(data)) return { current: data };
  return byWindow(data, windows);
}

function byWindow(data: unknown[], windows: Windows): { current: unknown[]; previous: unknown[] } {
  const get = compilePath(windows.field);
  const [cFrom, cTo] = windows.current;
  const [pFrom, pTo] = windows.previous;
  const current: unknown[] = [];
  const previous: unknown[] = [];
  for (let i = 0; i < data.length; i++) {
    const row: unknown = data[i];
    const t = wallTime(get(row));
    if (t === undefined) continue;
    if (t >= cFrom && t < cTo) current.push(row);
    if (t >= pFrom && t < pTo) previous.push(row);
  }
  return { current, previous };
}

/** The column of each group a grouped compare panel sets against the window before: its `agg` set's first, else its first total, else its count. */
export function comparedColumn(p: Pick<Panel, "group" | "y" | "columns" | "agg" | "compare">): string {
  return totalFields(p)[0] ?? "count";
}

/**
 * The rows of a grouped compare panel: its rows split by window, each window grouped as the panel
 * groups, joined by the group's key. Each group holds its figures for this window, `before` (its
 * compared column over the window before) and `change` (this one less that). A group found in one
 * window only has nothing on the other side, nor a change.
 */
export function compareGroups(rows: unknown[], p: Parameters<typeof groupRows>[1], now: Date): Row[] {
  const windows = compareWindows(p.where, now);
  if (!windows) return groupRows(rows, p, now);
  const split = byWindow(rows, windows);
  const field = p.group!;
  const column = comparedColumn(p);
  const current = groupRows(split.current, p, now);
  const before = new Map(groupRows(split.previous, p, now).map((g) => [g[field], g[column]]));
  const out = current.map((g): Row => {
    const was = before.get(g[field]);
    before.delete(g[field]);
    const [a, b] = [toNumber(g[column]), toNumber(was)];
    return { ...g, before: was ?? null, change: a === undefined || b === undefined ? null : a - b };
  });
  const empty = Object.fromEntries(["count", ...totalFields(p)].map((c) => [c, null]));
  for (const [key, was] of before) out.push({ [field]: key, ...empty, before: was ?? null, change: null });
  return sortRows(out, field) as Row[];
}

/** `compare` on a number: `previous`, against the date window in the panel's own where. */
export function compareErrors(p: Panel): string[] {
  if (p.compare === undefined) return [];
  if (p.compare !== "previous") return ["compare must be previous"];
  if (p.agg === "streak") return ["compare doesn't work with streak"];
  // Whether a where is a date window is in its words, not in when it's read.
  const now = new Date(0);
  if (compareWindows(p.where, now)) return [];
  // Only the panel's own where is opened up to the window before, so one in a block above can't be compared.
  return (p.upstream ?? []).some((stage) => compareWindows(stage.where, now))
    ? ["compare needs the date window in this panel's own where"]
    : ["compare needs a date window in where, e.g. where: {at: this week}"];
}

/** `compare` on a table or bar: as on a number, for groups that aren't periods, one bar each. */
export function groupedCompareErrors(p: Panel): string[] {
  if (p.compare === undefined) return [];
  if (!p.group) return [`compare on a ${p.view} needs group, e.g. group: category`];
  if (p.per) return ["compare works on groups, not periods; leave out per"];
  if (p.stack !== undefined) return ["compare doesn't work with stack"];
  if (p.agg === "share") return ["compare doesn't work with share"];
  return compareErrors(p);
}
