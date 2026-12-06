import type { Row } from "../data.ts";
import { minuteIn, pad } from "../time.ts";

const DAY = 86_400_000;
/** Rows one repeating event may add, and how many candidate dates are tried to find them. */
const MAX_ROWS = 2_000;
const MAX_STEPS = 100_000;
const WEEKDAYS = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"];

interface Prop {
  name: string;
  params: Record<string, string>;
  value: string;
}

/**
 * A moment as the calendar wrote it: a day number (days since 1970-01-01 on the calendar, not
 * in any zone), a minute of that day, and the zone the clock was read in. No zone is the reader's own.
 */
interface When {
  allday: boolean;
  day: number;
  minutes: number;
  zone?: string;
}

interface Rule {
  freq: "DAILY" | "WEEKLY" | "MONTHLY" | "YEARLY";
  interval: number;
  count?: number;
  until?: When;
  /** Weekdays, Monday = 0; WEEKLY only. */
  byday: number[];
  /** The weekday weeks start on, Monday = 0. */
  wkst: number;
}

interface Ev {
  uid: string;
  summary: string;
  location: string;
  description: string;
  start: When;
  /** Timed events: milliseconds from start to end. All-day events: days covered. */
  length: number;
  rule?: Rule;
  excluded: Set<string>;
}


/**
 * Reads the events of an iCalendar file as rows `{summary, start, end, allday, location,
 * description, uid}` with local times. Repeating events become one row per occurrence from a year
 * before `now` to a year after; a rule this reader doesn't understand leaves the event as one row.
 * Events that can't be read are left out. With `stamps`, as an import keeps them, times are the
 * same text on every device (see stampOf here): the clock of the event's own zone with its offset.
 */
export function parseICS(text: string, now: Date, stamps = false): Row[] {
  const events = eventsOf(text);
  // An edited occurrence of a repeating event comes as its own event; the original is dropped.
  const replaced = new Map<string, Set<string>>();
  for (const props of events) {
    const id = props.find((p) => p.name === "RECURRENCE-ID");
    const when = id && whenOf(id);
    if (!when) continue;
    const uid = textOf(props, "UID");
    if (!replaced.has(uid)) replaced.set(uid, new Set());
    for (const k of keysOf(when)) replaced.get(uid)!.add(k);
  }
  const from = new Date(now);
  from.setFullYear(from.getFullYear() - 1);
  const to = new Date(now);
  to.setFullYear(to.getFullYear() + 1);

  const rows: Row[] = [];
  for (const props of events) {
    try {
      if (/^cancelled$/i.test(textOf(props, "STATUS"))) continue;
      const ev = readEvent(props);
      if (!ev) continue;
      for (const k of replaced.get(ev.uid) ?? []) ev.excluded.add(k);
      const isOverride = props.some((p) => p.name === "RECURRENCE-ID");
      if (ev.rule && !isOverride) occurrences(ev, ev.rule, from.getTime(), to.getTime(), stamps, rows);
      else rows.push(rowOf(ev, ev.start, stamps));
    } catch {
      // One bad event doesn't spoil the calendar.
    }
  }
  return rows.sort((a, b) => {
    const sa = a.start as string, sb = b.start as string;
    return sa < sb ? -1 : sa > sb ? 1 : 0;
  });
}

// ---- Lines ------------------------------------------------------------------------------------

/** The VEVENTs of a file, each as its own content lines; alarms and other parts inside one are left out. */
function eventsOf(text: string): Prop[][] {
  const lines = text.replace(/\r\n?|\n/g, "\n").replace(/\n[ \t]/g, "").split("\n");
  const events: Prop[][] = [];
  let current: Prop[] | undefined;
  let nested = 0;
  for (const line of lines) {
    const prop = propOf(line);
    if (!prop) continue;
    if (prop.name === "BEGIN") {
      if (current) nested++;
      else if (prop.value.toUpperCase() === "VEVENT") current = [];
    } else if (prop.name === "END") {
      if (current && nested) nested--;
      else if (current && prop.value.toUpperCase() === "VEVENT") {
        events.push(current);
        current = undefined;
      }
    } else if (current && !nested) {
      current.push(prop);
    }
  }
  return events;
}

/** Splits at `sep` outside double quotes. */
function splitUnquoted(text: string, sep: string): string[] {
  const parts: string[] = [];
  let quoted = false, from = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '"') quoted = !quoted;
    else if (text[i] === sep && !quoted) {
      parts.push(text.slice(from, i));
      from = i + 1;
    }
  }
  parts.push(text.slice(from));
  return parts;
}

/** `NAME;PARAM=a;PARAM2="b":value` */
function propOf(line: string): Prop | undefined {
  let quoted = false;
  let colon = -1;
  for (let i = 0; i < line.length; i++) {
    const c = line.charCodeAt(i);
    if (c === 34) quoted = !quoted;
    else if (c === 58 && !quoted) { colon = i; break; }
  }
  if (colon <= 0) return undefined;
  const head = line.slice(0, colon);
  const value = line.slice(colon + 1);
  if (!head.includes(";")) return { name: head.toUpperCase(), params: {}, value };
  const [name, ...params] = splitUnquoted(head, ";");
  const out: Record<string, string> = {};
  for (let i = 0; i < params.length; i++) {
    const p = params[i];
    const eq = p.indexOf("=");
    if (eq > 0) out[p.slice(0, eq).toUpperCase()] = p.slice(eq + 1).replace(/^"|"$/g, "");
  }
  return { name: name.toUpperCase(), params: out, value };
}

const unescape = (v: string) => v.replace(/\\([nN,;\\])/g, (_, c: string) => (c === "n" || c === "N" ? "\n" : c));

function textOf(props: Prop[], name: string): string {
  const p = props.find((q) => q.name === name);
  return p ? unescape(p.value) : "";
}

// ---- Times ------------------------------------------------------------------------------------

const formats = new Map<string, Intl.DateTimeFormat | null>();
const dayOffsets = new Map<string, Map<number, number>>();
let badZones = 0;

/** The formatter that reads a clock in a zone; null for a zone this runtime doesn't know. */
function formatIn(zone: string): Intl.DateTimeFormat | null {
  let f = formats.get(zone);
  if (f === undefined) {
    try {
      f = new Intl.DateTimeFormat("en-US", {
        timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric",
      });
      formats.set(zone, f);
    } catch {
      f = null;
      if (badZones < 64) { formats.set(zone, null); badZones++; }
    }
  }
  return f;
}

/** Raw Intl offset lookup (ms ahead of UTC) without intermediate object allocations. */
function rawOffsetAt(t: number, f: Intl.DateTimeFormat): number {
  const parts = f.formatToParts(t);
  let y = 0, m = 0, d = 0, h = 0, mi = 0, s = 0;
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    switch (p.type) {
      case "year": y = Number(p.value); break;
      case "month": m = Number(p.value); break;
      case "day": d = Number(p.value); break;
      case "hour": h = Number(p.value); break;
      case "minute": mi = Number(p.value); break;
      case "second": s = Number(p.value); break;
    }
  }
  return Date.UTC(y, m - 1, d, h % 24, mi, s) - t;
}

/**
 * How far ahead of UTC the zone's clock is at `t`: caches UTC days whose start and end have the
 * same offset (363/365 days), falling back to exact `rawOffsetAt(t, f)` on DST transition days.
 */
function offsetAt(t: number, zone: string, f: Intl.DateTimeFormat): number {
  let cache = dayOffsets.get(zone);
  if (!cache) {
    cache = new Map<number, number>();
    dayOffsets.set(zone, cache);
  }
  const utcDay = Math.floor(t / DAY);
  let cached = cache.get(utcDay);
  if (cached === undefined) {
    const start = utcDay * DAY;
    const o0 = rawOffsetAt(start, f);
    const o1 = rawOffsetAt(start + DAY, f);
    cached = o0 === o1 ? o0 : NaN;
    if (cache.size > 4096) cache.clear();
    cache.set(utcDay, cached);
  }
  return Number.isNaN(cached) ? rawOffsetAt(t, f) : cached;
}

/** The moment a clock reading (as if it were UTC) was in a zone, plus its offset; the second pass settles clock changes. */
function inZoneOffset(clock: number, zone: string): { t: number; off: number } {
  if (zone === "UTC") return { t: clock, off: 0 };
  const f = formatIn(zone)!;
  const first = offsetAt(clock, zone, f);
  const t = clock - first;
  const second = offsetAt(t, zone, f);
  return second === first ? { t, off: first } : { t: clock - second, off: second };
}

const dateTextCache = new Map<number, string>();
const offsetTextCache = new Map<number, string>();

function offsetSuffix(off: number): string {
  let s = offsetTextCache.get(off);
  if (s === undefined) {
    const m = Math.round(Math.abs(off) / 60_000);
    s = `${off < 0 ? "-" : "+"}${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
    offsetTextCache.set(off, s);
  }
  return s;
}

function instantWithOffset(w: When): { t: number; off?: number } {
  if (w.zone) return inZoneOffset(w.day * DAY + w.minutes * 60_000, w.zone);
  const d = new Date(w.day * DAY);
  return { t: new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), Math.floor(w.minutes / 60), w.minutes % 60).getTime() };
}

function instant(w: When): number {
  return instantWithOffset(w).t;
}

function dateText(day: number): string {
  let s = dateTextCache.get(day);
  if (s === undefined) {
    const d = new Date(day * DAY);
    s = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
    if (dateTextCache.size > 4096) dateTextCache.clear();
    dateTextCache.set(day, s);
  }
  return s;
}

/** `20261224`, `20261224T180000`, `20261224T180000Z`, with TZID and VALUE=DATE as parameters. */
function parseWhen(value: string, params: Record<string, string>): When | undefined {
  const m = value.trim().match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?(Z)?)?$/i);
  if (!m) return undefined;
  const day = Date.UTC(+m[1], +m[2] - 1, +m[3]) / DAY;
  const check = new Date(day * DAY);
  if (check.getUTCMonth() !== +m[2] - 1 || check.getUTCDate() !== +m[3]) return undefined;
  if (m[4] === undefined || params.VALUE?.toUpperCase() === "DATE") return { allday: true, day, minutes: 0 };
  const zone = m[7] ? "UTC" : params.TZID && formatIn(params.TZID) ? params.TZID : undefined;
  return { allday: false, day, minutes: +m[4] * 60 + +m[5], zone };
}

const whenOf = (p: Prop) => parseWhen(p.value, p.params);

/** What a moment is called when another says it is the same one: a day, or an exact time. */
function keysOf(w: When): string[] {
  return w.allday ? [`d${w.day}`] : [`t${instant(w)}`];
}

/** `P1D`, `PT1H30M`, `P2W`, as milliseconds. */
function durationMs(value: string): number | undefined {
  const m = value.trim().match(/^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/i);
  if (!m || !m.slice(1).some(Boolean)) return undefined;
  const [w, d, h, mi, s] = m.slice(1).map((x) => Number(x ?? 0));
  return (((w * 7 + d) * 24 + h) * 60 + mi) * 60_000 + s * 1000;
}

// ---- Events -----------------------------------------------------------------------------------

function readEvent(props: Prop[]): Ev | undefined {
  const startProp = props.find((p) => p.name === "DTSTART");
  const start = startProp && whenOf(startProp);
  if (!start) return undefined;
  const endProp = props.find((p) => p.name === "DTEND");
  const end = endProp && whenOf(endProp);
  const dur = props.find((p) => p.name === "DURATION");
  const span = dur && durationMs(dur.value);

  let length: number;
  if (start.allday) {
    const days = end ? end.day - start.day : span !== undefined ? Math.round(span / DAY) : 1;
    length = Math.max(1, days);
  } else {
    length = Math.max(0, end ? instant(end) - instant(start) : span ?? 0);
  }

  const excluded = new Set<string>();
  for (const p of props) {
    if (p.name !== "EXDATE") continue;
    for (const v of p.value.split(",")) {
      const w = parseWhen(v, p.params);
      if (w) for (const k of keysOf(w)) excluded.add(k);
    }
  }
  const rrule = props.find((p) => p.name === "RRULE");
  return {
    uid: textOf(props, "UID"),
    summary: textOf(props, "SUMMARY"),
    location: textOf(props, "LOCATION"),
    description: textOf(props, "DESCRIPTION"),
    start,
    length,
    rule: rrule && ruleOf(rrule.value),
    excluded,
  };
}

function rowOf(ev: Ev, w: When, stamps: boolean, pre?: { t: number; off?: number }): Row {
  if (w.allday) {
    return { summary: ev.summary, start: dateText(w.day), end: dateText(w.day + ev.length - 1), allday: true, location: ev.location, description: ev.description, uid: ev.uid };
  }
  const computed = pre ?? instantWithOffset(w);
  const start = stamps ? stampOf(w, 0, computed) : minuteIn(computed.t);
  const end = stamps ? stampOf(w, ev.length, computed) : minuteIn(computed.t + ev.length);
  return { summary: ev.summary, start, end, allday: false, location: ev.location, description: ev.description, uid: ev.uid };
}

function clockText(c: number): string {
  const day = Math.floor(c / DAY);
  const remMin = Math.floor((c - day * DAY) / 60_000);
  return `${dateText(day)}T${pad(Math.floor(remMin / 60))}:${pad(remMin % 60)}`;
}

/**
 * A moment of an event `ms` after `w`, as the same text on every device: the clock of the event's
 * zone with that zone's offset then (`Z` times are `+00:00`). A floating time, which names no zone,
 * keeps its clock as written and no offset: each device reads it as its own local time.
 */
function stampOf(w: When, ms: number, pre?: { t: number; off?: number }): string {
  if (!w.zone) return clockText(w.day * DAY + w.minutes * 60_000 + ms);
  const base = pre ?? instantWithOffset(w);
  const t = base.t + ms;
  const off = w.zone === "UTC"
    ? 0
    : ms === 0 && base.off !== undefined
      ? base.off
      : offsetAt(t, w.zone, formatIn(w.zone)!);
  return `${clockText(t + off)}${offsetSuffix(off)}`;
}

// ---- Recurrence -------------------------------------------------------------------------------

/** The rule, or undefined when it holds anything beyond what is expanded here. */
function ruleOf(text: string): Rule | undefined {
  const parts = new Map<string, string>();
  for (const part of text.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 1) return undefined;
    parts.set(part.slice(0, eq).toUpperCase(), part.slice(eq + 1));
  }
  if ([...parts.keys()].some((k) => !["FREQ", "INTERVAL", "COUNT", "UNTIL", "BYDAY", "WKST"].includes(k))) return undefined;
  const freq = parts.get("FREQ")?.toUpperCase();
  if (freq !== "DAILY" && freq !== "WEEKLY" && freq !== "MONTHLY" && freq !== "YEARLY") return undefined;
  const number = (key: string, fallback: number | undefined) => {
    const v = parts.get(key);
    return v === undefined ? fallback : /^[1-9]\d*$/.test(v) ? Number(v) : NaN;
  };
  const interval = number("INTERVAL", 1)!;
  const count = number("COUNT", undefined);
  if (Number.isNaN(interval) || Number.isNaN(count)) return undefined;

  let until: When | undefined;
  if (parts.has("UNTIL")) {
    until = parseWhen(parts.get("UNTIL")!, {});
    if (!until) return undefined;
  }
  const byday: number[] = [];
  if (parts.has("BYDAY")) {
    if (freq !== "WEEKLY") return undefined;
    for (const d of parts.get("BYDAY")!.toUpperCase().split(",")) {
      const i = WEEKDAYS.indexOf(d);
      if (i < 0) return undefined;
      byday.push(i);
    }
  }
  const wkst = WEEKDAYS.indexOf((parts.get("WKST") ?? "MO").toUpperCase());
  if (wkst < 0) return undefined;
  return { freq, interval, count, until, byday, wkst };
}

/** Monday = 0; day 0 (1970-01-01) was a Thursday. */
const weekdayOf = (day: number) => (((day + 3) % 7) + 7) % 7;

const daysIn = (year: number, month: number) => new Date(Date.UTC(year, month + 1, 0)).getUTCDate();

/** The days a rule falls on, in order and without end; dates a month or year doesn't have are skipped. */
function* days(rule: Rule, start: number, skipBefore?: number): Generator<number> {
  const first = new Date(start * DAY);
  const y = first.getUTCFullYear(), m = first.getUTCMonth(), d = first.getUTCDate();
  const interval = rule.interval;
  if (rule.freq === "DAILY") {
    const n0 = skipBefore !== undefined && skipBefore > start ? Math.floor((skipBefore - start) / interval) : 0;
    for (let n = n0; n < MAX_STEPS; n++) yield start + n * interval;
  } else if (rule.freq === "WEEKLY") {
    const offsets = (rule.byday.length ? rule.byday : [weekdayOf(start)]).map((w) => (w - rule.wkst + 7) % 7).sort((a, b) => a - b);
    const weekStart = start - ((weekdayOf(start) - rule.wkst + 7) % 7);
    const n0 = skipBefore !== undefined && skipBefore > weekStart + 6
      ? Math.max(0, Math.floor((skipBefore - weekStart - 6) / (7 * interval)))
      : 0;
    for (let n = n0; n < MAX_STEPS; n++) {
      const base = weekStart + 7 * n * interval;
      for (let j = 0; j < offsets.length; j++) {
        const day = base + offsets[j];
        if (day >= start) yield day;
      }
    }
  } else if (rule.freq === "MONTHLY") {
    let n0 = 0;
    if (skipBefore !== undefined && skipBefore > start) {
      const target = new Date(skipBefore * DAY);
      const diffMonths = (target.getUTCFullYear() - y) * 12 + (target.getUTCMonth() - m) - 1;
      if (diffMonths > 0) n0 = Math.floor(diffMonths / interval);
    }
    for (let n = n0; n < MAX_STEPS; n++) {
      const month = m + n * interval;
      const yy = y + Math.floor(month / 12), mm = month % 12;
      if (d <= daysIn(yy, mm)) yield Date.UTC(yy, mm, d) / DAY;
    }
  } else {
    let n0 = 0;
    if (skipBefore !== undefined && skipBefore > start) {
      const diffYears = new Date(skipBefore * DAY).getUTCFullYear() - y - 1;
      if (diffYears > 0) n0 = Math.floor(diffYears / interval);
    }
    for (let n = n0; n < MAX_STEPS; n++) {
      const yy = y + n * interval;
      if (d <= daysIn(yy, m)) yield Date.UTC(yy, m, d) / DAY;
    }
  }
}

function occurrences(ev: Ev, rule: Rule, from: number, to: number, stamps: boolean, out: Row[]): void {
  const allday = ev.start.allday;
  // A date-only UNTIL ends at the end of that day, as the event's clock reads it.
  const until = rule.until && (allday ? rule.until.day : instant(rule.until.allday ? { ...rule.until, allday: false, minutes: 1439, zone: ev.start.zone } : rule.until));
  const fromDay = Math.floor(from / DAY) - 2;
  const toDay = Math.ceil(to / DAY) + 2;
  const untilDay = until === undefined ? Infinity : (allday ? until : Math.ceil(until / DAY) + 2);
  // Without COUNT, we can jump straight to `fromDay` (safe ±2-day margin covers every UTC offset).
  const skipBefore = rule.count === undefined ? fromDay : undefined;
  const hasExcluded = ev.excluded.size > 0;
  const w: When = { ...ev.start };
  let counted = 0, steps = 0, added = 0;
  for (const day of days(rule, ev.start.day, skipBefore)) {
    if (++steps > MAX_STEPS) break;
    // Fast skip for COUNT rules strictly before the window (and strictly before UNTIL).
    if (day < fromDay && day + 2 < untilDay) {
      if (rule.count !== undefined && ++counted > rule.count) break;
      continue;
    }
    if (day > toDay) break;
    w.day = day;
    const pre = instantWithOffset(w);
    const t = pre.t;
    if (until !== undefined && (allday ? day : t) > until) break;
    if (rule.count !== undefined && ++counted > rule.count) break;
    if (t > to) break;
    if (t < from) continue;
    if (hasExcluded) {
      const key = allday ? `d${day}` : `t${t}`;
      if (ev.excluded.has(key) || (!allday && ev.excluded.has(`d${day}`))) continue;
    }
    out.push(rowOf(ev, w, stamps, pre));
    if (++added >= MAX_ROWS) break;
  }
}
