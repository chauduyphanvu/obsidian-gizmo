/**
 * Time, in one place. A stamp an app saves is the clock where it was saved, with that place's
 * offset: `2026-11-19T08:14-08:00`. Stamps from before (and dates people type) have no offset and
 * are local time. A stamp is read two ways:
 * - toTime, the moment: for order, elapsed time, `between`, `<` and `>`, deadlines;
 * - wallTime, the clock as lived: for dates, days, weeks and what is shown, so a dose logged at
 *   08:00 abroad is 08:00 on the day it was lived, wherever it is read.
 * Without an offset the two agree. Periods are local unless a zone is given: rhythms' deadlines are
 * worked out in the zone of the device the person used last (see device.ts).
 */

export const DAY = 86_400_000;

export const pad = (n: number) => String(n).padStart(2, "0");

/** The two digits at i as a number, or -1. */
function twoDigits(s: string, i: number): number {
  const a = s.charCodeAt(i) - 48, b = s.charCodeAt(i + 1) - 48;
  return a >= 0 && a <= 9 && b >= 0 && b <= 9 ? a * 10 + b : -1;
}

const MONTH_DAYS = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function isValidCivil(y: number, m: number, d: number): boolean {
  if (d < 1) return false;
  if (m === 2) {
    const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
    return d <= (leap ? 29 : 28);
  }
  return d <= MONTH_DAYS[m];
}

/** Exact proleptic Gregorian UTC days since 1970-01-01 (valid for valid calendar dates). */
function utcDays(y: number, m: number, d: number): number {
  const yr = m <= 2 ? y - 1 : y;
  const era = Math.floor(yr / 400);
  const yoe = yr - era * 400;
  const doy = Math.floor((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + d - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

let localMonthOffsets = new Map<number, number>();
let localMonthTz: string | undefined;

/**
 * Constant local timezone offset (minutes, matching Date.getTimezoneOffset()) for an entire
 * calendar month when no DST or LMT shift occurs anywhere in that month, else NaN.
 */
function localMonthOffset(y: number, m: number): number {
  const tz = tzKey();
  if (tz !== localMonthTz) {
    localMonthTz = tz;
    localMonthOffsets = new Map<number, number>();
  }
  const key = y * 13 + m;
  let off = localMonthOffsets.get(key);
  if (off === undefined) {
    const prevOff = new Date(y, m - 1, 0).getTimezoneOffset();
    const midOff = new Date(y, m - 1, 15).getTimezoneOffset();
    const nextOff = new Date(y, m, 1).getTimezoneOffset();
    const startMs = new Date(y, m - 1, 1).getTime();
    off = prevOff === midOff && prevOff === nextOff && startMs === utcDays(y, m, 1) * DAY + prevOff * 60_000
      ? prevOff
      : NaN;
    if (localMonthOffsets.size >= 4096) localMonthOffsets.clear();
    localMonthOffsets.set(key, off);
  }
  return off;
}

function localTimeMs(y: number, m: number, d: number, hour: number, minute: number): number {
  if (isValidCivil(y, m, d)) {
    const off = localMonthOffset(y, m);
    if (!Number.isNaN(off)) return utcDays(y, m, d) * DAY + (hour * 60 + minute + off) * 60_000;
  }
  return new Date(y, m - 1, d, hour, minute).getTime();
}

/**
 * Validates `YYYY-MM-DD`, `YYYY-MM-DDTHH:MM`, and `YYYY-MM-DDTHH:MM±HH:MM` without allocating any
 * `Date` or wrapper object. Mode controls what is computed:
 * - "valid": returns 1 when valid, NaN when invalid (zero Date / Date.UTC calls).
 * - "moment": returns UTC epoch ms (zero Date / Date.UTC call for valid 22-char offset stamps).
 * - "wall": returns local clock ms (cached midnight on non-DST days, exact Date fallback on DST days).
 */
function parseStampMode(v: string, mode: "valid" | "moment" | "wall"): number {
  const len = v.length;
  if (len !== 10 && len !== 16 && len !== 22) return NaN;
  const century = twoDigits(v, 0), year = twoDigits(v, 2), month = twoDigits(v, 5), day = twoDigits(v, 8);
  if (century < 1 || year < 0 || v.charCodeAt(4) !== 45 || v.charCodeAt(7) !== 45 || month < 1 || month > 12 || day < 1 || day > 31) return NaN;
  if (len === 10) {
    return mode === "valid" ? 1 : localTimeMs(century * 100 + year, month, day, 0, 0);
  }
  const hour = twoDigits(v, 11), minute = twoDigits(v, 14);
  if (v.charCodeAt(10) !== 84 || v.charCodeAt(13) !== 58 || hour < 0 || hour > 23 || minute < 0 || minute > 59) return NaN;
  if (len === 16) {
    return mode === "valid" ? 1 : localTimeMs(century * 100 + year, month, day, hour, minute);
  }
  const c16 = v.charCodeAt(16);
  const sign = c16 === 43 ? 1 : c16 === 45 ? -1 : 0;
  const oh = twoDigits(v, 17), om = twoDigits(v, 20);
  if (!sign || oh < 0 || oh > 14 || v.charCodeAt(19) !== 58 || om < 0 || om > 59) return NaN;
  if (mode === "valid") return 1;
  const y = century * 100 + year;
  if (mode === "wall") return localTimeMs(y, month, day, hour, minute);
  const baseUtc = isValidCivil(y, month, day)
    ? utcDays(y, month, day) * DAY + (hour * 60 + minute) * 60_000
    : Date.UTC(y, month - 1, day, hour, minute);
  return baseUtc - sign * (oh * 60 + om) * 60_000;
}

/** Whether text is a date or a stamp in one of the forms saving writes, and nothing more. */
export function isStamp(v: string): boolean {
  return !Number.isNaN(parseStampMode(v, "valid"));
}

const ISO = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::\d{2}(?:\.\d{1,9})?)?(?:(Z)|([+-]\d{2}):?(\d{2}))?$/i;

/**
 * A date or time from outside (a file, another vault) as a saved stamp, the same text on every
 * device: a date or a stamp as it is; an ISO time with its seconds dropped, keeping the clock and
 * offset it was written with (`Z` is `+00:00`), so it reads as the same day and minute everywhere.
 * An ISO time with no offset is floating: it keeps its clock, which each device reads as its own
 * local time. Undefined for any other text.
 */
export function stampFrom(v: string): string | undefined {
  const text = v.trim();
  if (isStamp(text)) return text;
  const m = ISO.exec(text);
  if (!m) return undefined;
  const stamp = `${m[1]}T${m[2]}${m[3] ? "+00:00" : m[4] ? `${m[4]}:${m[5]}` : ""}`;
  return isStamp(stamp) ? stamp : undefined;
}

const ISO_PREFIX = /^\d{4}-\d{2}-\d{2}/;

function parseIsoFallback(v: string): number | undefined {
  if (v.length < 10 || v.charCodeAt(4) !== 45 || v.charCodeAt(7) !== 45) return undefined;
  if (!ISO_PREFIX.test(v)) return undefined;
  const t = Date.parse(v.length === 10 ? `${v}T00:00` : v);
  return Number.isNaN(t) ? undefined : t;
}

/** Epoch seconds, epoch ms, or a date string, as the moment it names; anything else is not a time. */
export function toTime(v: unknown): number | undefined {
  if (typeof v === "string") {
    const t = parseStampMode(v, "moment");
    if (!Number.isNaN(t)) return t;
    return parseIsoFallback(v);
  }
  if (typeof v === "number") {
    if (v > 1e11) return v;
    if (v > 1e8) return v * 1000;
    return undefined;
  }
  if (v instanceof Date) return v.getTime();
  return undefined;
}

/**
 * A time as the clock read where it was saved, as local time here: what a saved stamp's date and
 * hour are. Anything that isn't a saved stamp (an epoch, a web site's ISO time) is its moment.
 */
export function wallTime(v: unknown): number | undefined {
  if (typeof v === "string") {
    const t = parseStampMode(v, "wall");
    if (!Number.isNaN(t)) return t;
    return parseIsoFallback(v);
  }
  return toTime(v);
}

/** A saved stamp as people read it, the clock where it was saved without its offset; other text as it is. */
export function shownStamp(v: string): string {
  return v.length === 22 && isStamp(v) ? v.slice(0, 16) : v;
}

/** Whether text is shaped like a saved stamp, whatever its numbers. */
function stampShape(v: string): boolean {
  if (v.length !== 10 && v.length !== 16 && v.length !== 22) return false;
  if (twoDigits(v, 0) < 0 || twoDigits(v, 2) < 0 || v.charCodeAt(4) !== 45 || twoDigits(v, 5) < 0 || v.charCodeAt(7) !== 45 || twoDigits(v, 8) < 0) return false;
  return v.length === 10 || (v.charCodeAt(10) === 84 && twoDigits(v, 11) >= 0 && v.charCodeAt(13) === 58 && twoDigits(v, 14) >= 0);
}

/** The UTC date of a time as YYYY-MM-DD; undefined outside years 0 to 9999, which that can't write. */
function utcDay(t: number): string | undefined {
  if (!(Math.abs(t) <= 8.64e15)) return undefined;
  const iso = new Date(t).toISOString();
  return iso.length === 24 ? iso.slice(0, 10) : undefined;
}

/**
 * A test for values in [from, to): their clock as lived, or with `byMoment` their moment (for `past`
 * and `upcoming`, which are about now, not a date). A stamp dated a week or more outside can't be in
 * it (an offset is under a day; a day past the month's end, day 00 or hour 24 moves it three days at
 * most), so most rows of a long list are ruled out by their text, without being read as a time.
 */
export function inWindow([from, to]: readonly [number, number], byMoment = false): (v: unknown) => boolean {
  const before = utcDay(from - 7 * DAY) ?? "";
  const after = `${utcDay(to + 7 * DAY) ?? "~"}T~`;
  const read = byMoment ? toTime : wallTime;
  return (v) => {
    if (typeof v === "string" && (v < before || v > after) && stampShape(v)) return false;
    const t = read(v);
    return t !== undefined && t >= from && t < to;
  };
}

/** A local time's date only, `YYYY-MM-DD`, without formatting the time or allocating a wrapper. */
export function stampDate(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** A local time's date, minute and both, as typed into notes: `2026-11-19`, `08:14`, `2026-11-19T08:14`. */
export function stampParts(d: Date): { at: string; date: string; time: string } {
  const date = stampDate(d);
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return { at: `${date}T${time}`, date, time };
}

/** What a save stamps a row with: the local clock and its offset, `2026-11-19T08:14-08:00`; with `seconds`, `08:14:05`. */
export function stampOf(d: Date, seconds = false): string {
  const off = -d.getTimezoneOffset();
  const abs = Math.abs(off);
  return `${stampParts(d).at}${seconds ? `:${pad(d.getSeconds())}` : ""}${off < 0 ? "-" : "+"}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

// ---- Calendars ----------------------------------------------------------------------------------

/** A clock reading: month from 0, weekday from 0 = Sunday, as Date gives them. */
interface Fields { y: number; m: number; d: number; h: number; mi: number; wd: number }

/** Reading and setting the clock in local time, or in a named zone (an IANA name, e.g. Asia/Ho_Chi_Minh). */
interface Calendar {
  fields(t: number): Fields;
  /** The moment the clock shows this; days, hours and minutes past their range roll over, as Date does. */
  at(y: number, m: number, d: number, h?: number, mi?: number): number;
}

const local: Calendar = {
  fields(t) {
    const x = new Date(t);
    return { y: x.getFullYear(), m: x.getMonth(), d: x.getDate(), h: x.getHours(), mi: x.getMinutes(), wd: x.getDay() };
  },
  at: (y, m, d, h = 0, mi = 0) => new Date(y, m, d, h, mi).getTime(),
};

const WEEKDAY: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const calendars = new Map<string, Calendar>();

function zoned(zone: string): Calendar {
  let cal = calendars.get(zone);
  if (cal) return cal;
  const format = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", weekday: "short" });
  const fields = (t: number): Fields => {
    const parts = format.formatToParts(t);
    let y = 0, m = 0, d = 0, h = 0, mi = 0, wd = 0;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      switch (part.type) {
        case "year": y = Number(part.value); break;
        case "month": m = Number(part.value) - 1; break;
        case "day": d = Number(part.value); break;
        case "hour": h = Number(part.value); break;
        case "minute": mi = Number(part.value); break;
        case "weekday": wd = WEEKDAY[part.value] ?? 0; break;
      }
    }
    return { y, m, d, h, mi, wd };
  };
  /** How far the zone's clock is ahead of UTC at t (ms). */
  const offset = (t: number) => {
    const x = fields(t);
    return Date.UTC(x.y, x.m, x.d, x.h, x.mi) - Math.floor(t / 60_000) * 60_000;
  };
  cal = {
    fields,
    at(y, m, d, h = 0, mi = 0) {
      // The clock as if UTC, less the zone's offset: the offset a day before and a day after, which
      // differ only around a clock change. A time that happens twice is the first; one skipped over
      // moves on by the change, as Date does in local time.
      const wall = Date.UTC(y, m, d, h, mi);
      const before = wall - offset(wall - DAY), after = wall - offset(wall + DAY);
      if (before === after) return before;
      const shows = (t: number) => { const x = fields(t); return Date.UTC(x.y, x.m, x.d, x.h, x.mi) === wall; };
      const a = shows(before), b = shows(after);
      return a && b ? Math.min(before, after) : b && !a ? after : before;
    },
  };
  calendars.set(zone, cal);
  return cal;
}

let cachedProcessTz: string | undefined;

/** Current process TZ key, read lazily once to avoid C++ process.env.TZ overhead in hot loops. */
export function tzKey(): string {
  return (cachedProcessTz ??= (typeof process !== "undefined" ? (process.env.TZ ?? "") : ""));
}

let cachedTzKey: string | undefined;
let cachedLocalZone = "";

/** This device's time zone, as an IANA name. */
export function localZone(): string {
  const key = tzKey();
  if (cachedTzKey !== key) {
    cachedTzKey = key;
    cachedLocalZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  }
  return cachedLocalZone;
}

/** The calendar of a zone; local time when none is given, or the zone is this device's own. */
export function calendarOf(zone?: string): Calendar {
  if (!zone || zone === localZone()) return local;
  try {
    return zoned(zone);
  } catch {
    // A zone this device doesn't know: its own clock is the nearest there is.
    return local;
  }
}

export const PERIODS = ["day", "week", "month", "year"] as const;
export type Per = (typeof PERIODS)[number];

/** Start of the day, week (from Monday), month or year containing t, locally or in a zone. */
export function periodStart(t: number, per: Per, zone?: string): number {
  if (!zone || zone === localZone()) {
    const x = new Date(t);
    switch (per) {
      case "day":
        x.setHours(0, 0, 0, 0);
        return x.getTime();
      case "week":
        x.setFullYear(x.getFullYear(), x.getMonth(), x.getDate() - ((x.getDay() + 6) % 7));
        x.setHours(0, 0, 0, 0);
        return x.getTime();
      case "month":
        x.setFullYear(x.getFullYear(), x.getMonth(), 1);
        x.setHours(0, 0, 0, 0);
        return x.getTime();
      case "year":
        x.setFullYear(x.getFullYear(), 0, 1);
        x.setHours(0, 0, 0, 0);
        return x.getTime();
    }
  }
  const cal = calendarOf(zone);
  const { y, m, d, wd } = cal.fields(t);
  switch (per) {
    case "day": return cal.at(y, m, d);
    case "week": return cal.at(y, m, d - ((wd + 6) % 7));
    case "month": return cal.at(y, m, 1);
    case "year": return cal.at(y, 0, 1);
  }
}

/** The start of the period n periods away, counted in calendar units so clock changes don't matter. */
export function shiftPeriod(start: number, per: Per, n: number, zone?: string): number {
  if (!zone || zone === localZone()) {
    const x = new Date(start);
    switch (per) {
      case "day":
        x.setFullYear(x.getFullYear(), x.getMonth(), x.getDate() + n);
        x.setHours(0, 0, 0, 0);
        return x.getTime();
      case "week":
        x.setFullYear(x.getFullYear(), x.getMonth(), x.getDate() + 7 * n);
        x.setHours(0, 0, 0, 0);
        return x.getTime();
      case "month":
        x.setFullYear(x.getFullYear(), x.getMonth() + n, 1);
        x.setHours(0, 0, 0, 0);
        return x.getTime();
      case "year":
        x.setFullYear(x.getFullYear() + n, 0, 1);
        x.setHours(0, 0, 0, 0);
        return x.getTime();
    }
  }
  const cal = calendarOf(zone);
  const { y, m, d } = cal.fields(start);
  switch (per) {
    case "day": return cal.at(y, m, d + n);
    case "week": return cal.at(y, m, d + 7 * n);
    case "month": return cal.at(y, m + n, 1);
    case "year": return cal.at(y + n, 0, 1);
  }
}

/** Days in a month (month from 0): calendar arithmetic, the same in every zone. */
export function daysInMonth(y: number, m: number): number {
  return new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
}

/**
 * A date (`YYYY-MM-DD`) n days, weeks, months or years on: calendar arithmetic, the same in every
 * zone. A month or a year keeps its day, or takes the last day of a shorter month (Jan 31 and a month is Feb 28).
 */
export function stepDate(date: string, per: Per, n: number): string {
  const [y, m, d] = date.split("-").map(Number);
  const months = per === "month" ? n : per === "year" ? 12 * n : 0;
  const ny = y + Math.floor((m - 1 + months) / 12);
  const nm = (((m - 1 + months) % 12) + 12) % 12;
  const days = per === "day" ? n : per === "week" ? 7 * n : 0;
  const t = new Date(Date.UTC(ny, nm, Math.min(d, daysInMonth(ny, nm)) + days));
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}

/** A moment's date, `YYYY-MM-DD`, locally or in a zone. */
export function dayIn(t: number, zone?: string): string {
  const x = calendarOf(zone).fields(t);
  return `${x.y}-${pad(x.m + 1)}-${pad(x.d)}`;
}

/** A moment's date and minute, `YYYY-MM-DDTHH:MM`, locally or in a zone. */
export function minuteIn(t: number, zone?: string): string {
  const x = calendarOf(zone).fields(t);
  return `${x.y}-${pad(x.m + 1)}-${pad(x.d)}T${pad(x.h)}:${pad(x.mi)}`;
}

const THIS_PERIOD = /^this (week|month|year)$/;
const LAST_PERIOD = /^last (\d+) (day|week|month|year)s?$/;
const NEXT_DAYS = /^next (\d+) days?$/;
const BARE_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** The [from, to) times a date condition covers (`today`, `this week`, `last 7 days`, a date…), or undefined when it isn't one. */
export function dateWindow(cond: string, now: Date): [number, number] | undefined {
  const c = cond.trim().toLowerCase();
  const t = now.getTime();
  if (c === "past") return [-Infinity, t];
  if (c === "today") {
    const today = periodStart(t, "day");
    return [today, shiftPeriod(today, "day", 1)];
  }
  if (c === "yesterday") {
    const today = periodStart(t, "day");
    return [shiftPeriod(today, "day", -1), today];
  }
  if (c === "upcoming") return [periodStart(t, "day"), Infinity];
  let m = THIS_PERIOD.exec(c);
  if (m) {
    const per = m[1] as Per;
    const current = periodStart(t, per);
    return [current, shiftPeriod(current, per, 1)];
  }
  m = LAST_PERIOD.exec(c);
  if (m) {
    const per = m[2] as Per;
    const current = periodStart(t, per);
    return [shiftPeriod(current, per, -(Number(m[1]) - 1)), shiftPeriod(current, per, 1)];
  }
  m = NEXT_DAYS.exec(c);
  if (m) {
    const today = periodStart(t, "day");
    return [today, shiftPeriod(today, "day", Number(m[1]) + 1)];
  }
  // A bare date is that whole day, so it matches timestamps on it.
  m = BARE_DATE.exec(c);
  if (m) {
    const day = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime();
    return [day, shiftPeriod(day, "day", 1)];
  }
  return undefined;
}

/** Whole calendar days from now until the date (negative when past), counting the date as lived. */
export function daysUntil(to: string, now: Date): number {
  const t = wallTime(to) ?? Date.parse(to);
  return Math.round((periodStart(t, "day") - periodStart(now.getTime(), "day")) / DAY);
}

/** Time left on a timer, as minutes and seconds: 4:05. */
export function formatClock(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}
