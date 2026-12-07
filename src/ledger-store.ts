import { fnv1a, stableJson } from "./hash.ts";
import { DEFINITION_KEYS, KIND_KEYS, kindName } from "./store.ts";
import { areRules } from "./expect.ts";
import { ROW_FIELDS, lineOf } from "./kind.ts";
import { ASIDE_PLAN, ROW_INDEX, WHAT_IF, isWhatIf } from "./row-marks.ts";
import { isSealsFile } from "./seal.ts";
import type { Row } from "./data.ts";
import { toTime } from "./time.ts";
import {
  Clock, Folder, baseIds, compareEvents, eventId, eventLine, eventStamp, fold, foldOnto, logFile, logFileParts, logFolder, newRowId, parseLog, parseStamp, undoneEvents,
  type Conflict, type FoldBase, type FolderState, type LedgerEvent, type Op,
} from "./ledger.ts";
import { isPlainObject } from "./keys.ts";

/** What the ledger reads and writes through: files of any kind in the vault. */
export interface LedgerIO {
  /** The files directly in a folder, any extension. */
  filesIn(folder: string): string[];
  readFile(path: string): Promise<string>;
  /** Adds text at the end of a file, making it and its folders when there's none. */
  append(path: string, text: string): Promise<void>;
  /** Writes a whole file, making it and its folders when there's none. */
  writeFile(path: string, text: string): Promise<void>;
  frontmatter(path: string): Record<string, unknown> | undefined;
  /** A file's size in bytes, when the host knows it without reading the file; without it every log file is read. */
  size?(path: string): number | undefined;
}

/** Keys the snapshot adds to a data note beside its lists. */
export const SNAPSHOT_KEY = "gizmo-snapshot";
export const IDS_KEY = "gizmo-ids";
const HASH_KEY = "gizmo-hash";
/** Why a write is refused in the app as it was at a past time. */
export const PAST = "This is the app as it was; nothing can be changed here";
/** Why a write is refused in a what-if: only its own rows can be added, changed or taken out. */
export const AHEAD = "This is a what-if; only what-if rows can be added, changed or removed here";

/** What snapshots kept in the data note before checkpoints kept it: taken out at the next snapshot. */
const CONFLICTS_KEY = "gizmo-conflicts";
const GONE_KEY = "gizmo-gone";
/** Rows deleted (or added by an undone add) a checkpoint keeps, so a late copy of their add stays out. */
const MAX_GONE = 1000;
/** A recorded list keeps its newest rows in the data note; the app and the ledger have them all, up to the cap. */
export const NOTE_ROWS = 500;
const DAY = 86_400_000;
/** Events this old are settled: a checkpoint holds them, and late ones from before are rare. */
export const SETTLE_MS = 7 * DAY;
/** The snapshot's own keys, and Obsidian's lists of properties, which are no app's data. */
const META_KEYS = [SNAPSHOT_KEY, IDS_KEY, HASH_KEY, CONFLICTS_KEY, GONE_KEY, "tags", "aliases", "cssclasses"];

/** What a snapshot says it was folded from: how many lines of each log file, and the newest event's time. */
export interface SnapshotMark {
  files: Record<string, number>;
  at: string;
}

/** A row's id, carried on the rows a list source loads, not enumerable so rows still compare and save as typed. */
export const ROW_ID = Symbol("row id");

/** A row's cells another device set at the same time from the same value: the value that lost, and who set it. */
export const ROW_CONFLICTS = Symbol("row conflicts");

export function conflictsOf(row: unknown): { field: string; value: unknown; by: string }[] {
  const c = row && typeof row === "object" ? (row as Record<symbol, unknown>)[ROW_CONFLICTS] : undefined;
  return Array.isArray(c) ? (c as { field: string; value: unknown; by: string }[]) : [];
}

export function rowIdOf(row: unknown): string | undefined {
  const id = row && typeof row === "object" ? (row as Record<symbol, unknown>)[ROW_ID] : undefined;
  return typeof id === "string" ? id : undefined;
}

/** Marks a row handed out without the `matched` it holds, which names no logged row any more. */
const STALE_MATCH = Symbol("matched names no logged row");

const filled = (v: unknown) => v !== undefined && v !== null && v !== "";

/**
 * The lists a data note holds as a person or a snapshot wrote them: row lists and checklists, without
 * the snapshot's own keys. Rows take the ids in `kept` (a snapshot's) when it has as many, else ids
 * from their content.
 */
export function listsOf(fm: Record<string, unknown> | undefined, kept: Record<string, unknown> = {}): FoldBase {
  const base: FoldBase = { lists: {}, ticked: {} };
  for (const [k, v] of Object.entries(fm ?? {})) {
    // An empty list could be either kind; events say which it is.
    if (META_KEYS.includes(k) || !Array.isArray(v) || !v.length) continue;
    if (v.every((x) => typeof x === "string")) base.ticked[k] = v;
    else if (v.every((x) => x !== null && typeof x === "object" && !Array.isArray(x))) {
      const ids = kept[k];
      base.lists[k] = { rows: v as Row[], ids: Array.isArray(ids) && ids.length === v.length ? ids.map(String) : baseIds(v) };
    }
  }
  return base;
}

/** The names of the row lists a note holds. */
function listNames(fm: Record<string, unknown> | undefined): string[] {
  return Object.entries(fm ?? {}).filter(([k, v]) => !META_KEYS.includes(k) && Array.isArray(v) && v.length > 0 && v.every((x) => x !== null && typeof x === "object" && !Array.isArray(x))).map(([k]) => k);
}

/** The fingerprint of a note's lists, for telling a hand edit from the last snapshot. */
export function listsHash(fm: Record<string, unknown> | undefined): string {
  const keys = Object.keys(fm ?? {}).filter((k) => !META_KEYS.includes(k) && Array.isArray(fm![k])).sort();
  // Keys in a fixed order; rows as their note's text orders their keys, which a write and a read keep.
  return fnv1a(JSON.stringify(keys.map((k) => [k, fm![k]]))).toString(36);
}

/** A log file as read: how much of it (whole lines), a hash of that, and its events. */
interface LogFile {
  chars: number;
  hash: number;
  bytes: number;
  events: LedgerEvent[];
  /** Whole lines that aren't events: left out. */
  bad: number;
  /** The newest event's time (ms); 0 for none. */
  newest: number;
  /** Expected byte size of the next self-triggered modify echo after our own append, consumed once. */
  selfEcho?: number;
}

const encoder = new TextEncoder();
const bytesOf = (text: string) => encoder.encode(text).length;
const wallOf = (e: LedgerEvent) => eventStamp(e).wall;
const nameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);

const appListsHashCache = new WeakMap<Record<string, unknown>, string>();
function cachedAppListsHash(appFm: Record<string, unknown>): string {
  let h = appListsHashCache.get(appFm);
  if (h === undefined) {
    h = listsHash(appLists(appFm));
    appListsHashCache.set(appFm, h);
  }
  return h;
}

const deviceHashCache = new WeakMap<Record<string, unknown>, string>();
function cachedListsHash(fm: Record<string, unknown>): string {
  let h = deviceHashCache.get(fm);
  if (h === undefined) {
    h = listsHash(fm);
    deviceHashCache.set(fm, h);
  }
  return h;
}

/**
 * Every event up to a settled time, folded, kept beside the logs in a file of the device that wrote
 * it: opening an app folds only the events after it. `files` says how much of each log it read and
 * the newest time in it, so a log that hasn't changed and holds nothing newer needn't be read.
 */
interface Checkpoint {
  v: 1;
  /** What it was folded from: base.json and lists typed in the app note. */
  from: string;
  /** The caps its recorded lists were cut to. */
  caps: Record<string, number>;
  settled: number;
  files: Record<string, { n: number; bytes: number; newest: number }>;
  /** What the settled undos and redos left undone. */
  undone: string[];
  /** Undos and redos after it that name an event in it: folded in, so the events after it fold on. */
  accounted: string[];
  folder: FolderState;
}

const CHECKPOINT = /\/checkpoint-[^/]+\.json$/;

/** A note's lists and their fingerprint, each worked out once for each version of the note, when first needed. */
let noteListsMade = 0;

class NoteLists {
  /** Unique to this reading of the note: a new reading may hold other lists. */
  readonly id = ++noteListsMade;
  readonly version: number;
  readonly fm: Record<string, unknown> | undefined;
  private hash_: string | undefined;
  private lists_: FoldBase | undefined;

  constructor(version: number, fm: Record<string, unknown> | undefined) {
    this.version = version;
    this.fm = fm;
  }

  get hash(): string {
    return (this.hash_ ??= listsHash(this.fm));
  }

  get lists(): FoldBase {
    return (this.lists_ ??= listsOf(this.fm));
  }
}

interface NoteLog {
  files: Map<string, LogFile>;
  /** Reads under way, shared by readers that ask at once. */
  reading: Map<string, Promise<void>>;
  /** Files left unread: the checkpoint folded from holds all they did. */
  skipped: Set<string>;
  /** The checkpoint the fold started from, if any. */
  checkpoint?: Checkpoint;
  /** Files changed since read. */
  dirty: Set<string>;
  /** The lists folded so far, kept so new events are applied on top. */
  folder?: Folder;
  /** Every event the folder has seen, applied or not. */
  seen: Set<string>;
  /** Something changed that applying on top can't follow (a file cut short or gone, new caps): fold again. */
  reset: boolean;
  /** What the folder was made from: the app note's lists, caps, and the data note until it has a snapshot. */
  foldedFrom?: string;
  /** The data note's reading `state` was last given for: a new one says again whether it was edited by hand. */
  noteId?: number;
  version: number;
  /** Recorded lists keep only their newest rows. */
  caps: Record<string, number>;
  /** What `state` gave, handed out again while nothing changed. */
  state?: LedgerState;
  /** The app note and old device notes last given for this note, used when a reader doesn't know them. */
  appFm?: Record<string, unknown>;
  devices?: Record<string, unknown>[];
  /** Each row as handed out, with its id: made again only for rows an event changed. */
  out: Map<string, Row>;
  /** Events newly written or read since last incremental apply (avoids scanning all E events). */
  pending: LedgerEvent[];
  /** Cached undone set maintained incrementally alongside folder. */
  undone: Set<string>;
  /** Replay mode: last `until` folded and cached deduplicated sorted events + cursor. */
  foldedUntil?: number;
  sortedEvents?: LedgerEvent[];
  replayCursor: number;
  /** Cached serialized caps fingerprint. */
  capsKey: string;
}

/** Where a saved row came from: when its add was written (ms), on which device, and how many sets of its fields followed. */
export interface RowOrigin {
  at: number;
  device: string;
  sets: number;
}

/** A data note's lists as the ledger folds them, and whether its note was edited by hand since the last snapshot. */
export interface LedgerState {
  lists: Map<string, { rows: Row[]; conflicts: Conflict[] }>;
  ticked: Map<string, string[]>;
  undone: Set<string>;
  /** The data note's lists differ from what the last snapshot wrote: someone edited it. */
  handEdited: boolean;
  /** Whether a row stays out of a list whatever add of it comes: it was deleted, or the add of it undone. */
  gone(list: string, id: string): boolean;
  /** O(1) row lookup by list name and row id. */
  rowById(list: string, id: string): Row | undefined;
}

/**
 * Every app's data as the log of what happened to it (see ledger.ts): this device appends to its
 * own files, reads everyone's, and folds them onto the data note's last snapshot. The device that
 * runs background work writes that snapshot back into the data note, so the note stays readable
 * and searchable and opening an app needn't fold a year of events.
 */
export class Ledger {
  private io: LedgerIO;
  private device: () => string;
  private now: () => number;
  private clock = new Clock();
  private notes = new Map<string, NoteLog>();
  /** Told the path of each log file this device appended to. */
  onWrite: (path: string) => void = () => {};
  /** How many times each note changed, as told; a note's lists are read again only when it did. */
  private versions = new Map<string, number>();
  private noteLists = new Map<string, NoteLists>();
  /** base.json and checkpoints as last read (or being read), by path, with the version they were read at. */
  private readCache = new Map<string, { version: number; entry?: { text: string; parsed?: unknown }; read?: Promise<{ text: string; parsed?: unknown }> }>();

  /**
   * The lists as they were at this time (ms): only events up to it are folded, from the base kept
   * before the first snapshot (a snapshot may hold later ones), and nothing is written.
   */
  until: number | undefined;

  /**
   * A what-if: beside each data note's logs, this device's file `<device>.<branch>.branch` is folded
   * in too and is where every write goes. Not being a `.jsonl` log, no other ledger, checkpoint or
   * snapshot reads it.
   */
  private branch: string | undefined;

  constructor(io: LedgerIO, device: () => string, now: () => number, until?: number, branch?: string) {
    this.io = io;
    this.device = device;
    this.now = now;
    this.until = until;
    this.branch = branch;
  }

  /** Seals vouch for the logs and nothing else, so a sealed note is folded from them, never from a checkpoint. */
  private sealed(dataPath: string): boolean {
    return this.io.filesIn(logFolder(dataPath)).some(isSealsFile);
  }

  /** This ledger's branch file beside a data note's logs; undefined for a ledger that has none. */
  private branchFile(dataPath: string): string | undefined {
    return this.branch === undefined ? undefined : `${logFolder(dataPath)}/${this.device()}.${this.branch}.branch`;
  }

  private log(dataPath: string): NoteLog {
    let n = this.notes.get(dataPath);
    if (!n) {
      n = {
        files: new Map(), reading: new Map(), skipped: new Set(), dirty: new Set(), seen: new Set(),
        reset: true, version: 0, caps: {}, out: new Map(), pending: [], undone: new Set(), replayCursor: 0, capsKey: "{}",
      };
      this.notes.set(dataPath, n);
    }
    return n;
  }

  /** A file changed: when it is one of a data note's logs, or this ledger's branch, that note is read again. */
  fileChanged(path: string): string | undefined {
    const folder = path.slice(0, path.lastIndexOf("/"));
    const dataPath = `${folder.replace(/\/log$/, "")}.md`;
    if ((!path.endsWith(".jsonl") || !logFileParts(path)) && path !== this.branchFile(dataPath)) {
      this.versions.set(path, (this.versions.get(path) ?? 0) + 1);
      return undefined;
    }
    const n = this.notes.get(dataPath);
    if (!n) return dataPath;
    const had = n.files.get(path);
    // Skip redundant full-file re-read + hash on the immediate modify echo of our own append.
    if (had && had.selfEcho !== undefined && this.io.size?.(path) === had.selfEcho) {
      had.selfEcho = undefined;
      return dataPath;
    }
    if (had) had.selfEcho = undefined;
    n.dirty.add(path);
    n.version++;
    return dataPath;
  }

  /** Releases cached state when a note or log file is deleted. */
  fileDeleted(path: string): void {
    this.versions.delete(path);
    this.noteLists.delete(path);
    this.readCache.delete(path);
    this.notes.delete(path);
  }

  /**
   * Reads the log files that changed since last time; a file that grew is read past what was seen, any
   * other change in full. Unless `all`, a file the checkpoint folded from holds all of, unchanged, is
   * left unread.
   */
  private async refresh(dataPath: string, all = false): Promise<NoteLog> {
    const n = this.log(dataPath);
    const branch = this.branchFile(dataPath);
    const present = this.io.filesIn(logFolder(dataPath)).filter((p) => logFileParts(p) || p === branch);
    const presentSet = new Set(present);
    for (const p of [...n.files.keys(), ...n.skipped]) if (!presentSet.has(p)) {
      n.files.delete(p);
      n.skipped.delete(p);
      n.reset = true;
      n.state = undefined;
      n.sortedEvents = undefined;
    }
    for (let i = 0; i < present.length; i++) {
      const p = present[i];
      const read = n.files.has(p);
      if (read && !n.dirty.has(p)) continue;
      // A log is only appended to: one the same size as the checkpoint read it hasn't changed.
      if (!read && !all && this.settledIn(n, p)) {
        n.skipped.add(p);
        n.dirty.delete(p);
        continue;
      }
      n.skipped.delete(p);
      await this.read(n, p);
    }
    return n;
  }

  /** Whether the checkpoint folded from holds every event of this file, which hasn't changed since. */
  private settledIn(n: NoteLog, path: string): boolean {
    const mark = n.checkpoint?.files[nameOf(path)];
    return !!mark && mark.newest <= n.checkpoint!.settled && this.io.size?.(path) === mark.bytes;
  }

  private read(n: NoteLog, p: string): Promise<void> {
    const going = n.reading.get(p);
    if (going) return going;
    const run = this.readNow(n, p).finally(() => n.reading.delete(p));
    n.reading.set(p, run);
    return run;
  }

  private async readNow(n: NoteLog, p: string): Promise<void> {
    const text = await this.io.readFile(p).catch(() => "");
    const had = n.files.get(p);
    // Only complete lines: a line still being written is read when it ends.
    const end = text.lastIndexOf("\n") + 1;
    if (had && end >= had.chars && fnv1a(text, 0x811c9dc5, 0, had.chars) === had.hash) {
      if (end > had.chars) {
        const more = text.slice(had.chars, end);
        const { events, bad } = parseLog(more);
        had.bad += bad;
        for (let i = 0; i < events.length; i++) {
          const e = events[i];
          had.events.push(e);
          n.pending.push(e);
          const w = wallOf(e);
          if (w > had.newest) had.newest = w;
        }
        had.hash = fnv1a(more, had.hash);
        had.chars = end;
        had.bytes += bytesOf(more);
        n.state = undefined;
        n.sortedEvents = undefined;
      }
      n.dirty.delete(p);
      return;
    }
    const whole = text.slice(0, end);
    const { events, bad } = parseLog(whole);
    let newest = 0;
    for (let i = 0; i < events.length; i++) {
      const w = wallOf(events[i]);
      if (w > newest) newest = w;
    }
    n.files.set(p, { chars: end, hash: fnv1a(whole), bytes: bytesOf(whole), events, bad, newest });
    // A file read for the first time only adds events; one that changed otherwise needs a new fold.
    if (had) n.reset = true;
    else for (let i = 0; i < events.length; i++) n.pending.push(events[i]);
    n.dirty.delete(p);
    n.state = undefined;
    n.sortedEvents = undefined;
  }

  /** Every event read of a data note's logs. */
  private events(n: NoteLog): LedgerEvent[] {
    return [...n.files.values()].flatMap((f) => f.events);
  }

  /** A small file beside the logs (base.json, a checkpoint), read again only when it changed; readers asking at once share one read. */
  private async cached(path: string): Promise<{ text: string; parsed?: unknown }> {
    const version = this.versions.get(path) ?? 0;
    const had = this.readCache.get(path);
    if (had && had.version === version) return had.entry ?? (await had.read!);
    const read = this.io.readFile(path).catch(() => "").then((text) => {
      const entry = { text };
      const now = this.readCache.get(path);
      if (now?.version === version) now.entry = entry;
      return entry;
    });
    this.readCache.set(path, { version, read });
    return read;
  }

  /** Writes a small file beside the logs, keeping what was written as read. */
  private async writeKept(path: string, text: string, parsed?: unknown): Promise<void> {
    await this.io.writeFile(path, text);
    const version = (this.versions.get(path) ?? 0) + 1;
    this.versions.set(path, version);
    this.readCache.set(path, { version, entry: { text, parsed } });
  }

  /** Keeps the same newest rows of recorded lists as another ledger does: a replay folds as the live one. */
  capsFrom(other: Ledger): void {
    for (const [path, n] of other.notes) if (Object.keys(n.caps).length) this.setCaps(path, n.caps);
  }

  /** Keeps only the newest `cap` rows of these lists of a data note (what an app records on its own). */
  setCaps(dataPath: string, caps: Record<string, number>): void {
    const n = this.log(dataPath);
    const nextKey = stableJson(caps);
    if (n.capsKey === nextKey) return;
    n.caps = caps;
    n.capsKey = nextKey;
    n.reset = true;
    n.state = undefined;
  }

  /** Whether a data note holds lists an app records on its own (samples), which grow by the minute. */
  recorded(dataPath: string): boolean {
    return Object.keys(this.notes.get(dataPath)?.caps ?? {}).length > 0;
  }

  /** The version of a data note's log: it moves whenever an event is added or read. */
  version(dataPath: string): number {
    return this.notes.get(dataPath)?.version ?? 0;
  }

  /**
   * A data note's lists: the snapshot in the note, with the events after it; or, when that can't be
   * trusted (no snapshot, a late event from before it, an undo of an event in it), every event on
   * the base the first snapshot kept. Lists typed in the app note are the base of lists the data
   * note doesn't have. `caps` keeps the newest rows of recorded lists.
   */
  /** A data note's lists as it holds them now, worked out again only when it changed. */
  private listsIn(path: string): NoteLists {
    const fm = this.io.frontmatter(path);
    const version = this.versions.get(path) ?? 0;
    const kept = this.noteLists.get(path);
    if (kept && kept.version === version && kept.fm === fm) return kept;
    const lists = new NoteLists(version, fm);
    this.noteLists.set(path, lists);
    return lists;
  }

  /** A data note's log files, each with the lines in it that aren't events (left out) and its newest event's time (ms); every file is read for it. */
  async logFiles(dataPath: string): Promise<{ path: string; bad: number; newest: number }[]> {
    const n = await this.refresh(dataPath, true);
    return [...n.files].map(([path, f]) => ({ path, bad: f.bad, newest: f.newest }));
  }

  /** When each of a data note's events was written (ms), every device's: the moments its lists changed. */
  async times(dataPath: string): Promise<number[]> {
    const n = await this.refresh(dataPath, true);
    return [...n.files.values()].flatMap((f) => f.events.map((e) => parseStamp(e.t)!.wall));
  }

  /**
   * Where each row of a data note's lists came from, by row id: when the event that added it was
   * written (ms) and by which device, and how many times a field of it was set since. A row from
   * before the log (a note's own list) has no origin.
   */
  async origins(dataPath: string): Promise<Map<string, RowOrigin>> {
    const n = await this.refresh(dataPath, true);
    const out = new Map<string, RowOrigin>();
    for (const e of this.events(n).sort(compareEvents)) {
      if (e.op === "add" && !out.has(e.row)) out.set(e.row, { at: wallOf(e), device: e.d, sets: 0 });
      else if (e.op === "set") {
        const o = out.get(e.row);
        if (o) o.sets++;
      }
    }
    return out;
  }

  /**
   * The events of a data note's logs written after a time (ms), every device's, oldest first. Only
   * the log files of that time's month and later are read: a device writes each event to the file
   * of the month it writes it in, so older files hold nothing later.
   */
  async eventsAfter(dataPath: string, t: number): Promise<LedgerEvent[]> {
    const n = this.log(dataPath);
    const month = new Date(t).toISOString().slice(0, 7);
    const present = this.io.filesIn(logFolder(dataPath)).filter((p) => (logFileParts(p)?.month ?? "") >= month);
    for (const p of present) {
      if (n.files.has(p) && !n.dirty.has(p)) continue;
      n.skipped.delete(p);
      await this.read(n, p);
    }
    return present.flatMap((p) => n.files.get(p)?.events ?? []).filter((e) => wallOf(e) > t).sort(compareEvents);
  }

  /**
   * `appFm` and `devices` are the app note and old device notes; a reader that leaves them out (the
   * activity list, a store that doesn't know the device notes) gets the last ones given, so readers
   * don't fold the note again for each other.
   */
  async state(dataPath: string, given?: Record<string, unknown>, givenDevices?: Record<string, unknown>[]): Promise<LedgerState> {
    const n = this.log(dataPath);
    if (given) n.appFm = given;
    if (givenDevices) n.devices = givenDevices;
    const appFm = n.appFm ?? {};
    const devices = n.devices ?? [];
    const note = this.listsIn(dataPath);
    const fm = note.fm;
    const marked = readMark(fm) !== undefined;
    const handEdited = marked && note.hash !== fm?.[HASH_KEY];
    const live = this.until === undefined;
    // Once a note has a snapshot, folds start from base.json or a checkpoint, not the note: a new snapshot needn't fold again.
    const sealed = this.sealed(dataPath);
    const baseFrom = `${live ? "live" : "replay"}\n${sealed ? "sealed\n" : ""}${marked ? "marked" : `${note.id}\n${devices.map(cachedListsHash).join(",")}`}\n${cachedAppListsHash(appFm)}\n${n.capsKey}`;
    if (n.foldedFrom !== baseFrom) n.reset = true;
    if (n.noteId !== note.id) {
      n.noteId = note.id;
      n.state = undefined;
    }
    // A fold from a checkpoint reads only the logs it needs, once it knows which.
    if (!((n.reset || !n.folder) && marked && live)) await this.refresh(dataPath, !live);
    if (!n.reset && n.state && (live || n.foldedUntil === this.until)) return n.state;

    // Monotonic forward replay stepping: apply only events in (foldedUntil, this.until] in O(delta).
    if (!live && !n.reset && n.folder && n.foldedUntil !== undefined && n.sortedEvents !== undefined) {
      const target = this.until!;
      if (target >= n.foldedUntil) {
        const sorted = n.sortedEvents;
        let cur = n.replayCursor;
        let canAdvance = true;
        let endIdx = cur;
        while (endIdx < sorted.length && wallOf(sorted[endIdx]) <= target) {
          const op = sorted[endIdx].op;
          if (op === "undo" || op === "redo") { canAdvance = false; break; }
          endIdx++;
        }
        if (canAdvance) {
          for (let i = cur; i < endIdx; i++) {
            const e = sorted[i];
            this.clock.seen(e.t);
            n.folder.apply(e);
            n.seen.add(eventId(e));
          }
          n.replayCursor = endIdx;
          n.foldedUntil = target;
          for (const id of n.folder.takeTouched()) n.out.delete(id);
        } else {
          n.reset = true;
        }
      } else {
        n.reset = true;
      }
    } else if (live && !n.reset && n.folder) {
      // Events a save or a sync added since: inspect only `n.pending` (O(delta) instead of O(E)).
      const pending = n.pending;
      n.pending = [];
      let fresh: LedgerEvent[] = [];
      if (pending.length === 1) {
        const e = pending[0];
        if (!n.seen.has(eventId(e))) fresh = [e];
      } else if (pending.length > 1) {
        const uniq = new Map<string, LedgerEvent>();
        for (let i = 0; i < pending.length; i++) {
          const e = pending[i];
          const eid = eventId(e);
          if (!n.seen.has(eid) && !uniq.has(eid)) uniq.set(eid, e);
        }
        fresh = [...uniq.values()].sort(compareEvents);
      }
      let canApply = fresh.length === 0 || n.folder.follows(fresh[0]);
      if (canApply) {
        for (let i = 0; i < fresh.length; i++) {
          if (fresh[i].op === "undo" || fresh[i].op === "redo") { canApply = false; break; }
        }
      }
      if (canApply) {
        for (let i = 0; i < fresh.length; i++) {
          const e = fresh[i];
          this.clock.seen(e.t);
          n.folder.apply(e);
          n.seen.add(eventId(e));
        }
        for (const id of n.folder.takeTouched()) n.out.delete(id);
      } else {
        n.reset = true;
      }
    }

    if (n.reset || !n.folder) {
      n.foldedFrom = baseFrom;
      n.pending = [];
      n.folder = marked && live && !sealed ? await this.foldMarked(dataPath, n, appFm) : undefined;
      if (!n.folder) {
        n.checkpoint = undefined;
        await this.refresh(dataPath, true);
        const base = marked ? await this.base(dataPath) : withDevices(note.lists, devices);
        if (live) {
          const vis = this.events(n);
          n.folder = fold(vis, withApp(base, appFm), n.caps).folder;
          for (let i = 0; i < vis.length; i++) this.clock.seen(vis[i].t);
          n.seen = new Set(vis.map(eventId));
          const settled = -Infinity;
          n.undone = undoneEvents(vis.filter((e) => wallOf(e) > settled));
          n.sortedEvents = undefined;
          n.foldedUntil = undefined;
          n.replayCursor = 0;
        } else {
          // Cache deduplicated sorted events once for monotonic forward replay.
          if (!n.sortedEvents) {
            const allEv = this.events(n);
            const uniq = new Map<string, LedgerEvent>();
            for (let i = 0; i < allEv.length; i++) {
              const e = allEv[i];
              const eid = eventId(e);
              if (!uniq.has(eid)) uniq.set(eid, e);
            }
            n.sortedEvents = [...uniq.values()].sort(compareEvents);
          }
          const target = this.until!;
          const sorted = n.sortedEvents;
          let cut = 0;
          while (cut < sorted.length && wallOf(sorted[cut]) <= target) cut++;
          const vis = sorted.slice(0, cut);
          n.folder = fold(vis, withApp(base, appFm), n.caps).folder;
          for (let i = 0; i < vis.length; i++) this.clock.seen(vis[i].t);
          n.seen = new Set(vis.map(eventId));
          n.undone = undoneEvents(vis);
          n.foldedUntil = target;
          n.replayCursor = cut;
        }
      } else {
        const vis = this.events(n);
        for (let i = 0; i < vis.length; i++) this.clock.seen(vis[i].t);
        n.seen = new Set(vis.map(eventId));
        const settled = n.checkpoint?.settled ?? -Infinity;
        n.undone = undoneEvents(vis.filter((e) => wallOf(e) > settled), n.checkpoint?.undone);
      }
      n.out.clear();
      n.reset = false;
    }

    const lists = new Map<string, { rows: Row[]; conflicts: Conflict[] }>();
    let byListId: Map<string, Map<string, Row>> | undefined;
    const branch = this.branchFile(dataPath);
    const whatIf = new Set<string>();
    if (branch) {
      const bEv = n.files.get(branch)?.events;
      if (bEv) for (let i = 0; i < bEv.length; i++) if (bEv[i].op === "add") whatIf.add((bEv[i] as { row: string }).row);
    }
    const kind = kindName(appFm);
    const folded = n.folder;
    const hasCaps = n.capsKey !== "{}";
    let activeTotal = 0;
    const activeIds = hasCaps && n.out.size > 0 ? new Set<string>() : undefined;
    for (const [name, l] of folded.lists_()) {
      const byRow = l.conflicts.length > 0 ? new Map<string, { field: string; value: unknown; by: string }[]>() : undefined;
      if (byRow) {
        for (let i = 0; i < l.conflicts.length; i++) {
          const c = l.conflicts[i];
          let arr = byRow.get(c.row);
          if (!arr) byRow.set(c.row, (arr = []));
          arr.push({ field: c.field, value: c.value, by: c.by });
        }
      }
      // A kind's row is settled (or paired) only while the row its `matched` names is there and
      // logged, worked out here so an undo, a take-back from another vault and every device agree.
      let logged: Set<string> | undefined;
      if (name === kind) {
        logged = new Set<string>();
        for (let i = 0; i < l.rows.length; i++) if (lineOf(l.rows[i]) === "logged") logged.add(l.ids[i]);
      }
      const len = l.rows.length;
      activeTotal += len;
      const outRows = new Array<Row>(len);
      for (let i = 0; i < len; i++) {
        const r = l.rows[i];
        const id = l.ids[i];
        if (activeIds) activeIds.add(id);
        const stale = logged !== undefined && filled(r.matched) && !logged.has(String(r.matched));
        const kept = n.out.get(id);
        // A row keeps its place among the rows as handed out; one whose place changed is made again,
        // and so is one a what-if's add of its id came to name or stopped naming, or whose `matched` came to name a row gone.
        if (kept && (kept as Record<symbol, unknown>)[ROW_INDEX] === i && isWhatIf(kept) === whatIf.has(id) && ((kept as Record<symbol, unknown>)[STALE_MATCH] === true) === stale) {
          outRows[i] = kept;
          continue;
        }
        // Its id, and its place in the list for what still finds rows that way.
        const row = { ...r };
        if (stale) delete row.matched;
        Object.defineProperty(row, ROW_ID, { value: id });
        Object.defineProperty(row, ROW_INDEX, { value: i });
        const conflicts = byRow?.get(id);
        if (conflicts) Object.defineProperty(row, ROW_CONFLICTS, { value: conflicts });
        if (whatIf.has(id)) Object.defineProperty(row, WHAT_IF, { value: true });
        if (stale) Object.defineProperty(row, STALE_MATCH, { value: true });
        if (name === kind && lineOf(r) === "dismissed" && folded.setFrom(name, id, "line") === "planned") Object.defineProperty(row, ASIDE_PLAN, { value: true });
        n.out.set(id, row);
        outRows[i] = row;
      }
      lists.set(name, { rows: outRows, conflicts: l.conflicts });
    }
    // Prune capped-out rows from n.out so recorded lists don't leak memory.
    if (activeIds && n.out.size > activeTotal + 256) {
      for (const id of n.out.keys()) if (!activeIds.has(id)) n.out.delete(id);
    }
    const folder = n.folder;
    n.state = {
      lists,
      ticked: folder.ticked,
      undone: n.undone,
      handEdited: handEdited && live,
      gone: (list, id) => folder.isGone(list, id),
      rowById: (list, id) => {
        if (!byListId) byListId = new Map();
        let idMap = byListId.get(list);
        if (!idMap) {
          idMap = new Map();
          const rows = lists.get(list)?.rows;
          if (rows) {
            for (let i = 0; i < rows.length; i++) {
              const rid = rowIdOf(rows[i]);
              if (rid !== undefined) idMap.set(rid, rows[i]);
            }
          }
          byListId.set(list, idMap);
        }
        return idMap.get(id);
      },
    };
    return n.state;
  }

  /**
   * A snapshotted note's lists from the newest checkpoint that fits, with the events after it, reading
   * only the logs that have them; undefined when none fits, or folding on from it wouldn't give what
   * folding everything would: a late event from before it, a log cut short, an undo of an event in it.
   */
  private async foldMarked(dataPath: string, n: NoteLog, appFm: Record<string, unknown>): Promise<Folder | undefined> {
    const from = await this.checkpointFrom(dataPath, appFm);
    // One whose recorded lists were cut to fewer rows than are kept now can't give them all; one cut to
    // caps not known yet (an app just opened, before its blocks are read) gives what they will.
    const fits = (cp: Checkpoint) => Object.entries(n.caps).every(([list, cap]) => cp.caps[list] === undefined || cp.caps[list] >= cap);
    let best: Checkpoint | undefined;
    for (const p of this.io.filesIn(logFolder(dataPath)).filter((x) => CHECKPOINT.test(x))) {
      const cp = await this.checkpointAt(p);
      if (cp && cp.from === from && fits(cp) && (!best || cp.settled > best.settled)) best = cp;
    }
    if (!best) return undefined;
    n.checkpoint = best;
    await this.refresh(dataPath);
    const after = this.after(n, best);
    if (!after) return undefined;
    return foldOnto(Folder.load(best.folder, n.caps), after).folder;
  }

  /** The events after a checkpoint, when folding them onto it gives what folding everything would. */
  private after(n: NoteLog, cp: Checkpoint): LedgerEvent[] | undefined {
    const present = new Set([...n.files.keys(), ...n.skipped].map(nameOf));
    if (Object.keys(cp.files).some((name) => !present.has(name))) return undefined;
    const tail = new Map<string, LedgerEvent>();
    for (const [p, f] of n.files) {
      const mark = cp.files[nameOf(p)];
      if (mark && f.events.length < mark.n) return undefined;
      for (const [i, e] of f.events.entries()) {
        if (wallOf(e) > cp.settled) tail.set(eventId(e), e);
        // An event from before it that it didn't fold would apply out of order.
        else if (!mark || i >= mark.n) return undefined;
      }
    }
    const accounted = new Set(cp.accounted);
    for (const e of tail.values()) if ((e.op === "undo" || e.op === "redo") && !accounted.has(eventId(e)) && e.ev.some((id) => !tail.has(id))) return undefined;
    return [...tail.values()];
  }

  /** What a checkpoint must have been folded from to be folded on from now. */
  private async checkpointFrom(dataPath: string, appFm: Record<string, unknown>): Promise<string> {
    const base = await this.cached(`${logFolder(dataPath)}/base.json`);
    return fnv1a(`${base.text}\n${listsHash(appLists(appFm))}`).toString(36);
  }

  private async checkpointAt(path: string): Promise<Checkpoint | undefined> {
    const entry = await this.cached(path);
    if (entry.parsed === undefined) {
      try {
        const cp = JSON.parse(entry.text) as Checkpoint;
        entry.parsed = cp?.v === 1 && typeof cp.from === "string" && isPlainObject(cp.caps) && typeof cp.settled === "number" && isPlainObject(cp.files) && Array.isArray(cp.undone) && Array.isArray(cp.accounted) && isPlainObject(cp.folder) ? cp : null;
      } catch {
        entry.parsed = null;
      }
      // Release raw multi-MB JSON string once parsed into entry.parsed.
      entry.text = "";
    }
    return (entry.parsed as Checkpoint | null) ?? undefined;
  }

  /**
   * Writes this device's checkpoint, everything up to a week before the newest event, when that moved
   * on a day since its last or none fit. It folds every event, so it reads every log, about once a
   * day; then the settled logs are let go of, and read again only when they change.
   */
  private async checkpoint(dataPath: string, appFm: Record<string, unknown>): Promise<void> {
    if (this.sealed(dataPath)) return;
    const n = this.log(dataPath);
    const newest = this.events(n).reduce((m, e) => Math.max(m, wallOf(e)), 0);
    if (!newest) return;
    const settled = Math.min(newest, this.now()) - SETTLE_MS;
    const from = await this.checkpointFrom(dataPath, appFm);
    const path = `${logFolder(dataPath)}/checkpoint-${this.device()}.json`;
    const mine = await this.checkpointAt(path);
    if (mine && mine.from === from && stableJson(mine.caps) === stableJson(n.caps) && n.checkpoint && settled - mine.settled < DAY) return;
    await this.refresh(dataPath, true);
    const events = this.events(n);
    const upTo = events.filter((e) => wallOf(e) <= settled);
    if (!upTo.length) return;
    // An undo or redo still to settle that names a settled event is folded in with them.
    const accounted = events.filter((e) => (e.op === "undo" || e.op === "redo") && wallOf(e) > settled
      && e.ev.some((id) => (parseStamp(id.slice(id.indexOf("@") + 1))?.wall ?? Infinity) <= settled));
    const folder = fold([...upTo, ...accounted], withApp(await this.base(dataPath), appFm), n.caps).folder;
    const files: Checkpoint["files"] = {};
    for (const [p, f] of n.files) files[nameOf(p)] = { n: f.events.length, bytes: f.bytes, newest: f.newest };
    const cp: Checkpoint = { v: 1, from, caps: { ...n.caps }, settled, files, undone: [...undoneEvents(upTo)], accounted: accounted.map(eventId), folder: folder.save(MAX_GONE) };
    await this.writeKept(path, JSON.stringify(cp), cp);
    n.checkpoint = cp;
    for (const [p, f] of [...n.files]) if (f.newest <= settled && this.io.size?.(p) === f.bytes) {
      n.files.delete(p);
      n.skipped.add(p);
    }
  }

  /** What the data note held before its first snapshot, kept beside its logs. */
  private async base(dataPath: string): Promise<FoldBase> {
    const entry = await this.cached(`${logFolder(dataPath)}/base.json`);
    if (entry.parsed === undefined) {
      try {
        const b = JSON.parse(entry.text) as FoldBase;
        entry.parsed = isPlainObject(b.lists) && isPlainObject(b.ticked) ? b : { lists: {}, ticked: {} };
      } catch {
        entry.parsed = { lists: {}, ticked: {} };
      }
    }
    return entry.parsed as FoldBase;
  }

  /** Appends events this device makes; returns their ids. */
  async write(dataPath: string, ops: Op[]): Promise<string[]> {
    if (this.until !== undefined) throw new Error(PAST);
    if (!ops.length) return [];
    const n = await this.refresh(dataPath);
    const now = this.now();
    const branch = this.branchFile(dataPath);
    // A what-if names its own writer, so its events never share an id with this device's real ones.
    const d = branch === undefined ? this.device() : `${this.device()}.${this.branch}`;
    const events = ops.map((op) => ({ ...op, t: this.clock.next(now), d }));
    const path = branch ?? logFile(dataPath, d, new Date(now));
    // The file appended to is read first, so what's kept of it goes on from all it holds.
    if (n.skipped.delete(path)) await this.read(n, path);
    const text = events.map(eventLine).join("");
    await this.io.append(path, text);
    this.onWrite(path);
    const f: LogFile = n.files.get(path) ?? { chars: 0, hash: fnv1a(""), bytes: 0, events: [], bad: 0, newest: 0 };
    f.hash = fnv1a(text, f.hash);
    f.chars += text.length;
    f.bytes += bytesOf(text);
    f.selfEcho = f.bytes;
    for (let i = 0; i < events.length; i++) {
      const e = events[i];
      f.events.push(e);
      n.pending.push(e);
      const w = wallOf(e);
      if (w > f.newest) f.newest = w;
    }
    n.files.set(path, f);
    n.dirty.delete(path);
    n.state = undefined;
    n.sortedEvents = undefined;
    n.version++;
    return events.map(eventId);
  }

  /** Empties this ledger's branch beside a data note's logs, taking every what-if row there away; a branch never written stays unwritten. */
  async discard(dataPath: string): Promise<void> {
    const path = this.branchFile(dataPath);
    if (path === undefined || !this.io.filesIn(logFolder(dataPath)).includes(path)) return;
    await this.io.writeFile(path, "");
    this.fileChanged(path);
    this.onWrite(path);
  }

  /** Takes some what-if rows out of this ledger's branch beside a data note's logs, by their ids, leaving the others there. */
  async prune(dataPath: string, ids: ReadonlySet<string>): Promise<void> {
    const path = this.branchFile(dataPath);
    if (path === undefined || !this.io.filesIn(logFolder(dataPath)).includes(path)) return;
    const { events } = parseLog(await this.io.readFile(path));
    await this.io.writeFile(path, events.filter((e) => !("row" in e && ids.has(e.row))).map(eventLine).join(""));
    this.fileChanged(path);
    this.onWrite(path);
  }

  /** A new row's id, as this device would give it now. */
  newRowId(): string {
    return newRowId(this.device(), `${this.now()}:${Math.random()}`);
  }

  /**
   * Writes the folded lists back into the data note, with where they were folded to and the ids of
   * their rows. Before the first one, what the note held is kept as the base later folds start from.
   * A note edited by hand is left as it is, unless `force` (after Import, or to discard the edit).
   * `only` keeps some of a list's rows out of the note (a kind's note holds its logged rows); the
   * ids written say which rows it holds.
   */
  async snapshot(
    dataPath: string, appFm: Record<string, unknown>, writeNote: (fn: (fm: Record<string, unknown>) => void) => Promise<void>,
    force = false, devices: Record<string, unknown>[] = [], only?: (list: string, row: Row) => boolean,
  ): Promise<void> {
    const fm = this.io.frontmatter(dataPath);
    if (readMark(fm) === undefined) {
      const base = withDevices(this.listsIn(dataPath).lists, devices);
      if (Object.keys(base.lists).length || Object.keys(base.ticked).length) await this.writeKept(`${logFolder(dataPath)}/base.json`, JSON.stringify(base));
    }
    const state = await this.state(dataPath, appFm, devices);
    const n = this.log(dataPath);
    const files: Record<string, number> = {};
    let at = "";
    for (const [path, f] of n.files) {
      files[nameOf(path)] = f.events.length;
      for (const e of f.events) if (!at || compareTimes(e.t, at) > 0) at = e.t;
    }
    for (const path of n.skipped) files[nameOf(path)] = n.checkpoint?.files[nameOf(path)]?.n ?? 0;
    if (!at) return;
    await this.checkpoint(dataPath, appFm);
    if (state.handEdited && !force) return;
    // A list typed in the app note stays there until an event changes it; then the data note keeps it, as an edit always did.
    const kept = new Set([...Object.keys(fm ?? {}), ...devices.flatMap(listNames), ...[...n.files.values()].flatMap((f) => f.events.flatMap((e) => ("l" in e ? [e.l] : [])))]);
    // A recorded list keeps its newest rows in the note.
    const shown = (name: string, rows: Row[]) => {
      const held = only ? rows.filter((r) => only(name, r)) : rows;
      return n.caps[name] !== undefined ? held.slice(-NOTE_ROWS) : held;
    };
    await writeNote((note) => {
      for (const [name, l] of state.lists) if (kept.has(name)) note[name] = shown(name, l.rows).map((r) => ({ ...r }));
      for (const [name, items] of state.ticked) if (kept.has(name) && !state.lists.has(name)) note[name] = [...items];
      // Discarding a hand edit takes out the lists it added, so the note says what the log does.
      if (force) {
        for (const [k, v] of Object.entries(note)) {
          // Only lists of rows: a list of text (a property like people: [[Ann]]) may be the person's own.
          const rows = Array.isArray(v) && v.length && v.every((x) => isPlainObject(x));
          if (!META_KEYS.includes(k) && rows && !state.lists.has(k) && !state.ticked.has(k)) delete note[k];
        }
      }
      note[IDS_KEY] = Object.fromEntries([...state.lists].filter(([name]) => kept.has(name)).map(([name, l]) => [name, shown(name, l.rows).map((r) => rowIdOf(r)!)]));
      // Checkpoints keep these now.
      delete note[GONE_KEY];
      delete note[CONFLICTS_KEY];
      note[SNAPSHOT_KEY] = { files, at } satisfies SnapshotMark;
      note[HASH_KEY] = listsHash(note);
    });
  }

  /**
   * The rows a copy of a data note holds that its logs never had, as the adds that would take them
   * in: a row whose id, as the copy's snapshot wrote it, no event of the logs added and no base held.
   * A row the logs added and then changed or deleted is in them. Each add keeps the row's id, so the
   * add of it, if it comes later from the device that wrote it, makes no second row. A list edited
   * by hand in the copy no longer has an id for each row: its rows are told by what they hold, against
   * the rows its ids had when its snapshot was written, and a row none of them had takes an id from
   * what it holds. `logged` is how many of its rows the logs have.
   */
  async unlogged(dataPath: string, copyPath: string, appFm: Record<string, unknown> = {}): Promise<{ ops: Op[]; logged: number }> {
    const n = await this.refresh(dataPath, true);
    const key = (list: string, id: string) => `${list}\n${id}`;
    const known = new Set(this.events(n).flatMap((e) => (e.op === "add" ? [key(e.l, e.row)] : [])));
    const base = withApp(readMark(this.io.frontmatter(dataPath)) ? await this.base(dataPath) : this.listsIn(dataPath).lists, appFm);
    for (const [list, l] of Object.entries(base.lists)) for (const id of l.ids) known.add(key(list, id));
    const fm = this.io.frontmatter(copyPath);
    const written = isPlainObject(fm?.[IDS_KEY]) ? fm[IDS_KEY] : {};
    const copy = listsOf(fm, written);
    const mark = readMark(fm);
    let then: ReturnType<typeof fold> | undefined;
    const lists = Object.entries(copy.lists);
    const ops = lists.flatMap(([list, l]) => {
      const ids = written[list];
      const edited = Array.isArray(ids) && ids.length !== l.rows.length;
      const leftCounts = new Map<string, number>();
      if (edited) {
        then ??= fold([...n.files].flatMap(([path, f]) => f.events.slice(0, mark?.files[nameOf(path)] ?? 0)), base, n.caps);
        const had = then.lists.get(list) ?? { rows: [], ids: [] };
        const wrote = new Set(ids.map(String));
        for (let i = 0; i < had.ids.length; i++) {
          if (wrote.has(had.ids[i])) {
            const k = stableJson(had.rows[i]);
            leftCounts.set(k, (leftCounts.get(k) ?? 0) + 1);
          }
        }
      }
      const listOps: Op[] = [];
      for (let i = 0; i < l.rows.length; i++) {
        const v = l.rows[i];
        if (leftCounts.size > 0) {
          const k = stableJson(v);
          const rem = leftCounts.get(k) ?? 0;
          if (rem > 0) { leftCounts.set(k, rem - 1); continue; }
        }
        if (!known.has(key(list, l.ids[i]))) listOps.push({ op: "add", l: list, row: l.ids[i], v });
      }
      return listOps;
    });
    return { ops, logged: lists.reduce((sum, [, l]) => sum + l.rows.length, 0) - ops.length };
  }

  /**
   * The notes among `paths` that a sync made as copies of a data note (see syncCopies), each with
   * how many of its rows the logs never had. Only a note that carries a snapshot, with no logs of its
   * own, is one; named as iCloud names a copy, which another note may be named too, it must also
   * hold rows that the data note's logs have.
   */
  async copiesOf(dataPath: string, paths: readonly string[], appFm: Record<string, unknown> = {}): Promise<{ path: string; unlogged: number }[]> {
    // A note with logs of its own is the data note of an app, a kind or a store, whatever its name.
    const marked = syncCopies(dataPath, paths).filter((p) => readMark(this.io.frontmatter(p)) !== undefined && !this.io.filesIn(logFolder(p)).length);
    const copies = await Promise.all(marked.map(async (path) => ({ path, ...(await this.unlogged(dataPath, path, appFm)) })));
    return copies.filter((c) => c.logged > 0 || !numberedCopy(dataPath, c.path)).map((c) => ({ path: c.path, unlogged: c.ops.length }));
  }

  /**
   * What a hand edit changed against the folded lists, as events that would make the log say the
   * same: rows added or removed (an edited row is both), items ticked or unticked. A kind's rows
   * keep their ids (others point at them): an edited row is its fields set.
   */
  async importOps(dataPath: string, given?: Record<string, unknown>): Promise<Op[]> {
    const fm = this.io.frontmatter(dataPath);
    const n = await this.refresh(dataPath, true);
    const appFm = given ?? n.appFm ?? {};
    const mark = readMark(fm);
    const folded = fold(this.events(n), withApp(mark ? await this.base(dataPath) : { lists: {}, ticked: {} }, appFm), n.caps);
    const note = listsOf(fm);
    // The rows the note was written with, by their ids: a recorded list's older rows were never in it.
    const written = isPlainObject(fm?.[IDS_KEY]) ? fm[IDS_KEY] : {};
    const kind = kindName(appFm);
    const wrote = (name: string) => {
      const l = folded.lists.get(name) ?? { rows: [], ids: [] };
      const ids = written[name];
      // Without the ids it was written with, a kind's note still held only its logged rows.
      const keep = Array.isArray(ids) ? new Set(ids.map(String)) : name === kind ? new Set(l.ids.filter((_, i) => lineOf(l.rows[i]) === "logged")) : undefined;
      if (!keep) return l;
      const at = l.ids.flatMap((id, i) => (keep.has(id) ? [i] : []));
      return { rows: at.map((i) => l.rows[i]), ids: at.map((i) => l.ids[i]) };
    };
    const ops: Op[] = [];
    for (const [name, { rows }] of Object.entries(note.lists)) {
      const had = wrote(name);
      if (name === kind) {
        const pointed = new Set((folded.lists.get(name)?.rows ?? []).flatMap((r) => (filled(r.matched) ? [String(r.matched)] : [])));
        ops.push(...keptIds(name, rows, had, () => this.newRowId(), pointed));
        continue;
      }
      const leftMap = new Map<string, { idxs: number[]; pos: number }>();
      for (let i = 0; i < had.rows.length; i++) {
        const k = stableJson(had.rows[i]);
        let q = leftMap.get(k);
        if (!q) leftMap.set(k, (q = { idxs: [], pos: 0 }));
        q.idxs.push(i);
      }
      const matched = new Uint8Array(had.rows.length);
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i];
        const q = leftMap.get(stableJson(r));
        if (q && q.pos < q.idxs.length) matched[q.idxs[q.pos++]] = 1;
        else ops.push({ op: "add", l: name, row: this.newRowId(), v: r });
      }
      for (let i = 0; i < had.ids.length; i++) {
        if (!matched[i]) ops.push({ op: "del", l: name, row: had.ids[i] });
      }
    }
    for (const name of folded.lists.keys()) if (!note.lists[name] && Object.hasOwn(fm ?? {}, name)) for (const id of wrote(name).ids) ops.push({ op: "del", l: name, row: id });
    // A checklist emptied by hand is an empty list, which is neither kind: everything ticked is unticked.
    for (const [name, had] of folded.ticked) {
      const v = fm?.[name];
      if (!note.ticked[name] && Array.isArray(v) && v.length === 0) for (const i of had) ops.push({ op: "untick", l: name, item: i });
    }
    for (const [name, items] of Object.entries(note.ticked)) {
      const had = folded.ticked.get(name) ?? [];
      for (const i of items) if (!had.includes(i)) ops.push({ op: "tick", l: name, item: i });
      for (const i of had) if (!items.includes(i)) ops.push({ op: "untick", l: name, item: i });
    }
    return ops;
  }
}

/**
 * A hand edit of a kind's rows as events that keep each row's id: a row of the note is paired with
 * one it was written with, the same row first, then the rest in their order, and what differs is
 * set field by field. A row with no pair is added; one written that the note no longer has is
 * taken out. A new row never takes over the id of a row gone, and with it what that row was: the
 * id of a row that holds fields Gizmo keeps (another vault's row, say) goes only to a row with
 * those fields as they were, and that of a row others point at (a planned row's `matched`) only
 * to one at the same time.
 */
function keptIds(list: string, rows: Row[], had: { rows: Row[]; ids: string[] }, newId: () => string, pointed: ReadonlySet<string>): Op[] {
  const leftMap = new Map<string, { idxs: number[]; pos: number }>();
  for (let i = 0; i < had.rows.length; i++) {
    const k = stableJson(had.rows[i]);
    let q = leftMap.get(k);
    if (!q) leftMap.set(k, (q = { idxs: [], pos: 0 }));
    q.idxs.push(i);
  }
  const matched = new Uint8Array(had.rows.length);
  const paired: [Row, number][] = [];
  const unpaired: Row[] = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const q = leftMap.get(stableJson(r));
    if (q && q.pos < q.idxs.length) matched[q.idxs[q.pos++]] = 1;
    else unpaired.push(r);
  }
  const rest: number[] = [];
  for (let i = 0; i < had.rows.length; i++) if (!matched[i]) rest.push(i);
  const sigOf = (r: Row) => ROW_FIELDS.map((f) => stableJson(r[f])).join("\0");
  const restSig = new Map<number, { sig: string; at?: string }>();
  for (let k = 0; k < rest.length; k++) {
    const idx = rest[k];
    restSig.set(idx, { sig: sigOf(had.rows[idx]), at: pointed.has(had.ids[idx]) ? stableJson(had.rows[idx].at) : undefined });
  }
  const taken = new Set<number>();
  const fresh: Row[] = [];
  for (let u = 0; u < unpaired.length; u++) {
    const r = unpaired[u];
    const rSig = sigOf(r);
    let rAt: string | undefined;
    let found: number | undefined;
    for (let k = 0; k < rest.length; k++) {
      const j = rest[k];
      if (taken.has(j)) continue;
      const info = restSig.get(j)!;
      if (info.sig !== rSig) continue;
      if (info.at !== undefined) {
        rAt ??= stableJson(r.at);
        if (info.at !== rAt) continue;
      }
      found = j;
      break;
    }
    if (found === undefined) fresh.push(r);
    else {
      taken.add(found);
      paired.push([r, found]);
    }
  }
  const ops: Op[] = [];
  for (const [r, i] of paired) {
    const was = had.rows[i];
    for (const f of new Set([...Object.keys(was), ...Object.keys(r)])) {
      if (stableJson(was[f]) !== stableJson(r[f])) ops.push({ op: "set", l: list, row: had.ids[i], f, v: r[f], from: was[f] });
    }
  }
  for (const r of fresh) ops.push({ op: "add", l: list, row: newId(), v: r });
  for (const i of rest) if (!taken.has(i)) ops.push({ op: "del", l: list, row: had.ids[i] });
  return ops;
}

/** iCloud's ` 2` after a copy's name. */
const NUMBERED = " (?:[2-9]|[1-9]\\d)";

/** A data note's name as a pattern: its own brackets and dots are only text. */
const namePattern = (dataPath: string) => dataPath.slice(dataPath.lastIndexOf("/") + 1).replace(/\.md$/i, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The notes among `paths` that a sync made as copies of a data note, when two devices wrote it at
 * once: beside it, named from its own name as one of the sync services names a copy. `<name>
 * (conflict <device> <YYYYMMDD-HHMMSS>).md`, iCloud's `<name> 2.md`, Dropbox's `<name> (… conflicted
 * copy …).md` and Syncthing's `<name>.sync-conflict-<date>-<time>-<id>.md`. Only the name is
 * checked; whether a copy holds a snapshot is for the caller to see.
 */
export function syncCopies(dataPath: string, paths: readonly string[]): string[] {
  const cut = dataPath.lastIndexOf("/") + 1;
  const copy = new RegExp(`^${namePattern(dataPath)}(?: \\(conflict [^()]+ \\d{8}-\\d{6}\\)|${NUMBERED}| \\([^()]*conflicted copy[^()]*\\)|\\.sync-conflict-\\d{8}-\\d{6}-[A-Za-z0-9]+)\\.md$`);
  return paths.filter((p) => p.lastIndexOf("/") + 1 === cut && p.slice(0, cut) === dataPath.slice(0, cut) && copy.test(p.slice(cut))).sort();
}

/** Whether a sync copy is named as iCloud names one, `<name> 2.md`: a name that another note may have as its own. */
export function numberedCopy(dataPath: string, copyPath: string): boolean {
  return new RegExp(`^${namePattern(dataPath)}${NUMBERED}\\.md$`).test(copyPath.slice(copyPath.lastIndexOf("/") + 1));
}

/** The snapshot mark a data note carries; undefined for a note no snapshot wrote. */
export function readMark(fm: Record<string, unknown> | undefined): SnapshotMark | undefined {
  const m = fm?.[SNAPSHOT_KEY];
  if (!isPlainObject(m) || !isPlainObject(m.files) || typeof m.at !== "string") return undefined;
  return { files: Object.fromEntries(Object.entries(m.files).map(([k, v]) => [k, Number(v) || 0])), at: m.at };
}

function compareTimes(a: string, b: string): number {
  const pa = parseStamp(a)!;
  const pb = parseStamp(b)!;
  return pa.wall - pb.wall || pa.counter - pb.counter;
}

/**
 * A data note's lists with the rows each device kept in a note of its own under `devices: split`,
 * in the order they were saved; the first snapshot keeps them all in the base.
 */
function withDevices(base: FoldBase, devices: Record<string, unknown>[]): FoldBase {
  if (!devices.length) return base;
  const lists: FoldBase["lists"] = {};
  const names = new Set<string>(Object.keys(base.lists));
  const devRows = devices.map((d) => {
    const map = new Map<string, Row[]>();
    for (const [k, v] of Object.entries(d)) {
      if (META_KEYS.includes(k) || !Array.isArray(v) || !v.length || !v.every((x) => isPlainObject(x))) continue;
      names.add(k);
      map.set(k, v);
    }
    return map;
  });
  for (const name of names) {
    const rows: Row[] = [...(base.lists[name]?.rows ?? [])];
    for (let d = 0; d < devRows.length; d++) {
      const dr = devRows[d].get(name);
      if (dr) for (let i = 0; i < dr.length; i++) rows.push(dr[i]);
    }
    const keyed = rows.map((r, i) => ({ r, t: toTime(r.at) ?? 0, i }));
    keyed.sort((a, b) => a.t - b.t || a.i - b.i);
    const sorted = keyed.map((x) => x.r);
    lists[name] = { rows: sorted, ids: baseIds(sorted) };
  }
  return { lists, ticked: base.ticked };
}

/** What an app note holds that isn't the app: lists typed there. A kind note's own keys (its `match:` rules) are none. */
function appLists(appFm: Record<string, unknown>): Record<string, unknown> {
  const kind = kindName(appFm) !== undefined;
  return Object.fromEntries(Object.entries(appFm).filter(([k, v]) => !DEFINITION_KEYS.includes(k) && !(kind && KIND_KEYS.includes(k)) && !(k === "expect" && areRules(v))));
}

/** A base with the app note's own lists for those it lacks: lists typed there, not the keys that define the app. */
function withApp(base: FoldBase, appFm: Record<string, unknown>): FoldBase {
  const app = listsOf(appLists(appFm));
  const lists = { ...app.lists, ...base.lists };
  const ticked = { ...app.ticked, ...base.ticked };
  return { lists, ticked };
}
