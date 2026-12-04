/**
 * Away days: a range of days the person chose to be away, and the apps it covers. For a covered app,
 * a rhythm's window whose time to meet it (from its start to its deadline) overlaps the range counts
 * as neither met nor missed: Next asks nothing of it, and no miss is kept, told or pushed. A streak
 * skips each period that overlaps the range: the period neither adds to the run nor breaks it. The
 * ranges are kept in data.json, so every device and gizmod honour them. At most one is current or
 * still to come; past ones stay, so a streak that runs across them keeps running.
 */
import { metIn, plannedIn, windowAt, type Rhythm, type Window } from "./expect.ts";
import { isPlainObject } from "./keys.ts";
import { plural } from "./text.ts";

/** A stretch of time (ms): from `from`, up to but not including `to`. */
export interface Span {
  from: number;
  to: number;
}

/** One range of away days: `from` is the start of its first day, and `to` the start of the day after its last. */
export interface Away extends Span {
  /** The apps it covers, by path. */
  apps: string[];
  /** Its end was told (see backText). */
  told?: true;
}

/** The ranges data.json keeps, those that read as ranges. */
export function awayRanges(v: unknown): Away[] {
  if (!Array.isArray(v)) return [];
  return v.filter((r): r is Away => isPlainObject(r) && typeof r.from === "number" && typeof r.to === "number" && Array.isArray(r.apps) && r.apps.every((a) => typeof a === "string"));
}

/** The spans of the ranges that cover an app. */
export function awayFor(ranges: readonly Away[], path: string): Span[] {
  return ranges.filter((r) => r.apps.includes(path)).map(({ from, to }) => ({ from, to }));
}

/** Whether a rhythm's window counts as away: its time to meet it, from its start to its deadline, overlaps the spans. */
export function awayWindow(spans: readonly Span[], w: Window): boolean {
  return spans.some((s) => w.start < s.to && w.deadline > s.from);
}

/** Whether a period, from `start` up to `end`, overlaps the spans. */
export function awayPeriod(spans: readonly Span[], start: number, end: number): boolean {
  return spans.some((s) => start < s.to && end > s.from);
}

/** The range now, or the one still to come; undefined when there is none. */
export function currentAway(ranges: readonly Away[], now: number): Away | undefined {
  return ranges.find((r) => r.to > now);
}

/** A range that ended and whose end wasn't told yet. */
export function endedAway(ranges: readonly Away[], now: number): Away | undefined {
  return ranges.find((r) => r.to <= now && !r.told);
}

/** A local date, `2026-12-20`, as its day's start (ms); undefined when it isn't one. */
function dayStart(date: string): number | undefined {
  const m = /^(\d{4})-(\d\d)-(\d\d)$/.exec(date);
  if (!m) return undefined;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return d.getDate() === Number(m[3]) ? d.getTime() : undefined;
}

/** The start of the day after a moment's, locally (ms). */
function nextDay(t: number): number {
  const d = new Date(t);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
}

/** A range from its first and last days (local dates), covering `apps`; or why it can't be. */
export function awayRange(first: string, last: string, apps: string[], now: Date): Away | { error: string } {
  const from = dayStart(first);
  const end = dayStart(last);
  if (from === undefined || end === undefined) return { error: "Pick the first and the last day away." };
  if (end < from) return { error: "The last day can't come before the first." };
  const to = nextDay(end);
  if (to <= now.getTime()) return { error: "The last day is already over." };
  if (!apps.length) return { error: "Tick at least one app." };
  return { from, to, apps };
}

/** The ranges with `next` as the one now or still to come: past ranges stay, and one current or ahead gives way. */
export function withAway(ranges: readonly Away[], next: Away, now: number): Away[] {
  return [...ranges.filter((r) => r.to <= now), next];
}

/**
 * The ranges once the person ends the current one now: it ends with yesterday, so today asks as
 * usual, and is told; one that started today, or hadn't started, goes.
 */
export function endAway(ranges: readonly Away[], now: Date): Away[] {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  return ranges.flatMap((r) => {
    if (r.to <= now.getTime()) return [r];
    return r.from >= today ? [] : [{ ...r, to: today }];
  });
}

/** A day as the away line says it, `Jan 3`: a range is near enough that its year goes without saying. */
const dayText = (t: number) => new Date(t).toLocaleDateString("en-US", { month: "short", day: "numeric" });

/** What the sidebar and the Away window say of a range: `Away until Jan 3` (its last day), or `Away from Dec 20 until Jan 3` before it starts. */
export function awayText(r: Away, now: Date): string {
  const last = dayText(r.to - 1);
  return r.from > now.getTime() ? `Away from ${dayText(r.from)} until ${last}` : `Away until ${last}`;
}

/** What ends a range: End now while it runs; Cancel before it starts. */
export function endLabel(r: Away, now: Date): string {
  return r.from > now.getTime() ? "Cancel" : "End now";
}

/**
 * How many of a rhythm's windows a range left out: those it counts as away, of an app it covers,
 * that no row met and no planned row stood in for (whose own ask was asked), and that would have
 * asked: none whose deadline came before the rhythm was first checked (`since`, when known).
 */
export function leftOut(rule: Rhythm, rows: readonly unknown[], planned: readonly unknown[], range: Span, now: Date, zone?: string, since?: number): number {
  let n = 0;
  let w = windowAt(range.from, rule, zone);
  for (let i = 0; i < 1000 && w.start < range.to; i++) {
    const asks = since === undefined || w.deadline > since;
    if (asks && awayWindow([range], w) && !metIn(rows, rule, w, now) && !plannedIn(planned, rule, w, now)) n++;
    w = windowAt(w.end, rule, zone);
  }
  return n;
}

/** What the notice says when a range ends: how many asks were left out, in which apps. */
export function backText(left: readonly { app: string; n: number }[]): string {
  const total = left.reduce((sum, a) => sum + a.n, 0);
  if (!total) return "You're back: nothing was left out while you were away.";
  const apps = left.map((a) => `${a.app} (${a.n})`).join(", ");
  return `You're back: ${plural(total, "ask")} in ${plural(left.length, "app")} ${total === 1 ? "was" : "were"} left out while you were away: ${apps}.`;
}
