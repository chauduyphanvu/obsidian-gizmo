/**
 * Since you last looked: the rows that came into an app while the person wasn't looking at it on
 * this device, counted by where they came from. A row counts when anything but this device's own
 * hand added it: another device (gizmod among them), a member of a shared kind, a file read in, or
 * `record` taking a sample. When the person last looked at each app here is its mark, kept in a file
 * of this device's own; it moves to the time an app opens, and again as its tab closes.
 */
import type { Entry, LogStore } from "./activity.ts";
import { recordJobs } from "./background-record.ts";
import { EXPECT_MISSED } from "./background-rhythms.ts";
import { localeDate } from "./format.ts";
import { importedFile } from "./import.ts";
import { isPlainObject } from "./keys.ts";
import { compareEvents, eventId, parseStamp, undoneEvents, type LedgerEvent } from "./ledger.ts";
import type { Ledger } from "./ledger-store.ts";
import { kindDataPaths } from "./sources/kind.ts";
import type { AppSpec } from "./spec.ts";
import { plural, textOf } from "./text.ts";
import { stampParts } from "./time.ts";

/** The data notes an app's rows come from, each with the lists `record` samples into there. */
export type AppData = { dataPath: string; recorded: string[] }[];

/** An app's own data note, with what it records, and the data notes of the kinds it reads. */
export function appData(spec: AppSpec, dataPath: string): AppData {
  const kinds = kindDataPaths(spec.panels).filter((p) => p !== dataPath);
  return [{ dataPath, recorded: recordJobs(spec).map((j) => j.list) }, ...kinds.map((p) => ({ dataPath: p, recorded: [] }))];
}

/** What came into an app between two times. */
export interface Arrived {
  /** How many rows came from each source, by its name (a member, a file, a device), in the order they came. */
  from: Map<string, number>;
  /** How many samples `record` took. */
  samples: number;
  /** The ids of the rows counted. */
  rows: Set<string>;
}

/** How the sources of rows are told apart and named. */
export interface Namer {
  /** This device's id: a row its person added doesn't count. */
  me: string;
  deviceName(id: string): string | undefined;
  /** The file an import read, by the event that added each of its rows. */
  files: ReadonlyMap<string, string>;
}

/**
 * The rows added to these data notes after `from` and by `to` (ms) that are still there, by where
 * each came from: samples `record` took, together; a member of a shared kind, by the name its rows
 * carry; an import, by its file; another device, by its name. A row this device's person added
 * doesn't count, nor does one set aside as it came or since, nor a rhythm's miss: the device running
 * background work keeps those in `expect_missed` for itself, not as rows the app shows.
 */
export function arrivals(notes: readonly { events: readonly LedgerEvent[]; recorded: readonly string[] }[], from: number, to: number, names: Namer): Arrived {
  const out: Arrived = { from: new Map(), samples: 0, rows: new Set() };
  const count = (name: string) => out.from.set(name, (out.from.get(name) ?? 0) + 1);
  for (const note of notes) {
    const events = note.events.filter((e) => {
      const t = parseStamp(e.t)?.wall ?? 0;
      return t > from && t <= to;
    });
    const undone = undoneEvents(events);
    const gone = new Set(events.flatMap((e) => (e.op === "del" ? [`${e.l}\n${e.row}`] : [])));
    // The line a row was set to since it came: one set aside after it came, as Not mine does, isn't counted.
    const lines = new Map<string, unknown>();
    for (const e of [...events].sort(compareEvents)) if (e.op === "set" && e.f === "line" && !undone.has(eventId(e))) lines.set(`${e.l}\n${e.row}`, e.v);
    for (const e of events) {
      if (e.op !== "add" || e.l === EXPECT_MISSED || undone.has(eventId(e)) || gone.has(`${e.l}\n${e.row}`) || out.rows.has(e.row)) continue;
      const key = `${e.l}\n${e.row}`;
      if ((lines.has(key) ? lines.get(key) : e.v.line) === "dismissed") continue;
      const file = names.files.get(eventId(e));
      if (note.recorded.includes(e.l)) out.samples++;
      else if (typeof e.v.writer === "string") count(textOf(e.v.by ?? "") || "someone");
      else if (file !== undefined) count(file);
      else if (e.v.line === "attested") count("a file");
      else if (e.d !== names.me) count(names.deviceName(e.d) ?? "another device");
      else continue;
      out.rows.add(e.row);
    }
  }
  return out;
}

/** How many sources the line names before the rest are counted together. */
const NAMED = 3;

const SINCE_WEEKDAY: Intl.DateTimeFormatOptions = { weekday: "short" };
const SINCE_MD: Intl.DateTimeFormatOptions = { month: "short", day: "numeric" };
const SINCE_MDY: Intl.DateTimeFormatOptions = { month: "short", day: "numeric", year: "numeric" };

/** When the person last looked, as the line says it: `18:02` today, `Tue 18:02` this week, else `Nov 19`. */
function markText(t: number, now: Date): string {
  const d = new Date(t);
  const time = stampParts(d).time;
  if (t >= new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()) return time;
  if (t >= new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6).getTime()) return `${localeDate(d, "wd", SINCE_WEEKDAY, "en-US")} ${time}`;
  return d.getFullYear() !== now.getFullYear() ? localeDate(d, "mdy", SINCE_MDY, "en-US") : localeDate(d, "md", SINCE_MD, "en-US");
}

/**
 * The line under an app's title: `Since Tue 18:02: 3 from Sam, 14 from Checking 2026-11.csv, 2 from
 * iPhone and 12 more`, the first three sources named and the rows of the rest counted together;
 * undefined when nothing came.
 */
export function sinceText(a: Arrived, mark: number, now: Date): string | undefined {
  const phrases = [...a.from].map(([name, n]) => ({ n, text: `${n} from ${name}` }));
  if (a.samples) phrases.push({ n: a.samples, text: plural(a.samples, "sample") });
  if (!phrases.length) return undefined;
  const rest = phrases.slice(NAMED).reduce((sum, p) => sum + p.n, 0);
  return `Since ${markText(mark, now)}: ${phrases.slice(0, NAMED).map((p) => p.text).join(", ")}${rest ? ` and ${rest} more` : ""}`;
}

/** The file each import read, by the events that added its rows, from the activity entries of every device. */
function importFiles(entries: readonly Entry[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const e of entries) {
    const file = importedFile(e.what);
    if (file === undefined) continue;
    for (const c of e.changes) if (c.kind === "row-added" && c.event) out.set(c.event, file);
  }
  return out;
}

/**
 * When the person last looked at each app on this device, by its path: a file of this device's own,
 * read once and written whenever a mark moves, one write after another.
 */
export class Marks {
  private store: LogStore;
  private marks: Promise<Record<string, number>> | undefined;
  private writing: Promise<void> = Promise.resolve();
  private listeners = new Set<() => void>();

  constructor(store: LogStore) {
    this.store = store;
  }

  private all(): Promise<Record<string, number>> {
    this.marks ??= this.store.read().then((text) => {
      const parsed = text ? JSON.parse(text) as unknown : undefined;
      return isPlainObject(parsed) ? Object.fromEntries(Object.entries(parsed).filter(([, v]) => typeof v === "number")) as Record<string, number> : {};
    }).catch(() => ({}));
    return this.marks;
  }

  /** When the person last looked at an app here; undefined before the first time. */
  async get(path: string): Promise<number | undefined> {
    const all = await this.all();
    return Object.hasOwn(all, path) ? all[path] : undefined;
  }

  /** The person looked at an app at this time (ms). */
  set(path: string, at: number): void {
    void this.all().then((all) => {
      all[path] = at;
      this.save(all);
    });
  }

  /** A renamed app keeps its mark. */
  move(from: string, to: string): void {
    void this.all().then((all) => {
      if (!Object.hasOwn(all, from)) return;
      all[to] = all[from];
      delete all[from];
      this.save(all);
    });
  }

  /** Calls back whenever a mark moves; returns what stops it. */
  onChange(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => void this.listeners.delete(cb);
  }

  private save(all: Record<string, number>): void {
    const text = JSON.stringify(all);
    this.writing = this.writing.then(() => this.store.write(text)).catch(() => {});
    for (const cb of [...this.listeners]) cb();
  }
}

/** What Since needs of the plugin. */
export interface SinceEnv {
  ledger: Pick<Ledger, "eventsAfter" | "version"> | undefined;
  /** This device's id, which its events carry. */
  me: string;
  /** Every device's name, by its id. */
  deviceNames(): Promise<ReadonlyMap<string, string>>;
  /** The activity entries of every device: an import's names the file its rows came from. */
  entries(): Promise<readonly Entry[]>;
}

/**
 * Since you last looked, for the whole plugin: the marks, what came into an app between two times,
 * and, for the sidebar, how many rows came into each app since its mark.
 */
export class Since {
  readonly marks: Marks;
  private env: SinceEnv;
  /** Each app's count for the sidebar, with the mark and the versions of its data notes' logs it was worked out at. */
  private counts = new Map<string, { key: string; n: number }>();

  constructor(env: SinceEnv, marks: LogStore) {
    this.env = env;
    this.marks = new Marks(marks);
  }

  private async read(data: AppData, from: number, names: Omit<Namer, "me">, to = Infinity): Promise<Arrived> {
    const ledger = this.env.ledger;
    if (!ledger) return { from: new Map(), samples: 0, rows: new Set() };
    const notes = await Promise.all(data.map(async (n) => ({ events: await ledger.eventsAfter(n.dataPath, from), recorded: n.recorded })));
    return arrivals(notes, from, to, { me: this.env.me, ...names });
  }

  /** What came into an app's data notes after `from` and by `to` (ms), each source named. */
  async arrived(data: AppData, from: number, to: number): Promise<Arrived> {
    const [entries, devices] = await Promise.all([this.env.entries().catch(() => []), this.env.deviceNames().catch(() => new Map<string, string>())]);
    return this.read(data, from, { files: importFiles(entries), deviceName: (id) => devices.get(id) }, to);
  }

  /**
   * How many rows came into an app since its mark, as the sidebar counts them: samples aside, which
   * an app that records takes all day; none before it was first looked at here. Worked out again
   * only when its mark moved or a log of one of its data notes changed.
   */
  async count(path: string, data: AppData): Promise<number> {
    const ledger = this.env.ledger;
    const mark = await this.marks.get(path);
    if (!ledger || mark === undefined) return 0;
    // Taken before the read: a log that changes during it leaves a key that no longer matches.
    const key = `${mark}\n${data.map((n) => `${n.dataPath}\n${ledger.version(n.dataPath)}`).join("\n")}`;
    const kept = this.counts.get(path);
    if (kept?.key === key) return kept.n;
    const a = await this.read(data, mark, { files: new Map(), deviceName: () => undefined });
    const n = [...a.from.values()].reduce((sum, x) => sum + x, 0);
    this.counts.set(path, { key, n });
    return n;
  }

  /** Drops cached sidebar counts for a deleted app note. */
  drop(path: string): void {
    this.counts.delete(path);
  }

  /** Moves cached sidebar counts when an app note is renamed. */
  move(from: string, to: string): void {
    const kept = this.counts.get(from);
    if (!kept) return;
    this.counts.delete(from);
    this.counts.set(to, kept);
  }
}
