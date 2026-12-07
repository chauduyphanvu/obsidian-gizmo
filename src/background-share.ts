/**
 * Shared kinds, kept in step through their relay by the device that runs background work: what it
 * reads from the relay is taken in (see share-ingest.ts), and the rows this vault logged go out,
 * one sealed message each, with another add when one is changed, a retract when one stops being
 * logged and another add when it is logged again, each numbered with a version that only grows. A
 * save here never waits on the relay: a row is saved first, and goes when the relay answers. Each
 * member also posts which rows it holds from each writer, at which versions, so a writer sends its
 * rows again to a member it accepted that missed some, or missed a change, and the vault that made
 * a guest page sends again what the page sent; rows still reach everyone as long as two members are
 * online within the relay's keeping time of each other.
 */
import type { Change } from "./activity.ts";
import { storeOf } from "./actions.ts";
import type { AppEntry, BackgroundEnv } from "./background.ts";
import type { Row } from "./data.ts";
import { stableJson } from "./hash.ts";
import { lineOf, ROW_FIELDS } from "./kind.ts";
import { rowIdOf } from "./ledger-store.ts";
import {
  MAX_MESSAGE, kindKeys, messageBytes, open, readIdentity, seal, signerOf, type Holding, type KindKeys, type Opened, type Payload, type Signer,
} from "./share-crypto.ts";
import { ingest, plainName, remoteRow, remoteRowId, type Lack, type WriterState } from "./share-ingest.ts";
import { rowId } from "./ledger.ts";
import { ntfyRelay, type Relay } from "./share-relay.ts";
import type { KindSpec } from "./spec.ts";

/** What this vault decided about a writer of a kind, as data.json keeps it under `<kind path>\n<writer>`. */
export interface WriterRecord {
  name: string;
  state: WriterState;
  at: number;
  /** A guest page this vault made, for the map to say so. */
  guest?: true;
}

/** At most this many messages go out for a kind in one run: the rest go on the next. */
export const MAX_SENDS = 20;
/** Rows taken from one writer in an hour, at most: a flood waits, and catch-up brings it later. */
export const MAX_PER_HOUR = 200;
/** How often a member says what it holds when nothing changed. */
export const HAVE_EVERY_MS = 3_600_000;
const HOUR = 3_600_000;
/** Members whose summaries are kept, at most: only those this vault accepted, the longest silent dropped first. */
export const MAX_PEERS = 32;
/** A member behind is sent rows again at most this often, whatever it says meanwhile. */
export const CATCH_UP_EVERY_MS = 15 * 60_000;
/** What a guest page sent, kept to send again, at most this many of its newest messages a page. */
export const MAX_GUEST_KEPT = 200;
/** Adds held for a choice the kind lacks, at most this many a kind: the longest held go first. */
export const MAX_HELD = 200;
/** An add held this long (30 days) with nothing decided is dropped; its writer's catch-up may send it again. */
export const HELD_MS = 30 * 24 * 3_600_000;
/** Choices left out, at most this many a kind: the oldest go first. */
const MAX_LEFT = 200;

/** An add held because its row uses a choice this vault's kind lacks: as it opened, what it lacks, and when it was first held. */
interface HeldAdd {
  m: Opened;
  lacks: Lack[];
  at: number;
}

/** One choice a shared kind's held rows use, which this vault's kind lacks: who uses it, how many rows wait, and since when. */
export interface HeldChoice {
  field: string;
  value: string | number;
  names: string[];
  rows: number;
  since: number;
}

const leftKey = (l: Lack) => `${l.field}\n${String(l.value)}`;
const heldKey = (m: Opened) => `${m.writer}\n${m.payload.t === "have" ? "" : m.payload.id}`;
const versionOf = (m: Opened) => (m.payload.t === "have" ? 0 : m.payload.q ?? 0);

/** One device's record of one shared kind, kept in its own file. */
interface KindState {
  /** The last relay message read. */
  cursor?: string;
  /** This vault's rows sent: `a` added, `r` taken back since, `x` too long to send. */
  sent: Record<string, "a" | "r" | "x">;
  /** The version of the last add or take-back sent of each of this vault's rows. */
  v: Record<string, number>;
  /** What each of this vault's rows held when it was last added (or found too long), as a digest: a row that holds other fields now is sent again. */
  h: Record<string, string>;
  /** Of each row from another vault: the version of the add its fields are from, or minus the version of the take-back that set it aside (see ingest). */
  seen: Record<string, number>;
  /** What each guest page this vault made sent, as it came (sealed and signed by the page), by the page and the page's id for the row. */
  guests: Record<string, Record<string, string>>;
  /** What each other member said it holds, and when that was read. */
  peers: Record<string, { c: Record<string, Holding>; at: number }>;
  /** What this member last said it holds, and when. */
  told?: { c: string; at: number };
  /**
   * For each member behind: when its rows were last sent again, where the next batch starts, what it
   * held then, and how long to wait before the next batch when that didn't change.
   */
  resend: Record<string, { at: number; from: number; had?: string; wait?: number }>;
  /** Rows taken from each writer in the current hour. */
  hour: Record<string, [number, number]>;
  fails: number;
  next: number;
  /** Messages read that didn't open: changed, cut short, sealed with another key. */
  ignored: number;
  /**
   * Adds from accepted writers held because their rows use a choice this vault's kind lacks, by
   * writer and the writer's id for the row: taken in once the kind has the choice, and dropped when
   * the writer takes the row back or changes it, after HELD_MS, or past MAX_HELD.
   */
  held: Record<string, HeldAdd>;
  /** Choices the person left out, as `<field>\n<value>`: rows that use one are refused. */
  left: string[];
}

const fresh = (): KindState => ({ sent: {}, v: {}, h: {}, seen: {}, guests: {}, peers: {}, resend: {}, hour: {}, fails: 0, next: 0, ignored: 0, held: {}, left: [] });

/** The kinds a device's share file keeps, as it wrote them; none when it can't be read. */
function kindsIn(text: string | undefined): Record<string, KindState> {
  try {
    const parsed = text ? JSON.parse(text) as { v?: unknown; kinds?: unknown } : undefined;
    return parsed?.v === 1 && parsed.kinds && typeof parsed.kinds === "object" ? parsed.kinds as Record<string, KindState> : {};
  } catch {
    return {};
  }
}

/** What another device kept of a kind, taken into this device's record of it: of each row, the newer of the two. */
function takeIn(mine: KindState, theirs: Partial<KindState>): void {
  for (const [id, s] of Object.entries(theirs.sent ?? {})) {
    const v = theirs.v?.[id] ?? 0;
    if (mine.sent[id] !== undefined && v <= (mine.v[id] ?? 0)) continue;
    mine.sent[id] = s;
    if (v) mine.v[id] = v;
    if (theirs.h?.[id] !== undefined) mine.h[id] = theirs.h[id];
  }
  for (const [id, v] of Object.entries(theirs.seen ?? {})) if (Math.abs(v) > Math.abs(mine.seen[id] ?? 0)) mine.seen[id] = v;
  for (const [guest, kept] of Object.entries(theirs.guests ?? {})) mine.guests[guest] = { ...kept, ...mine.guests[guest] };
  // Rows another device held, and choices left out there, are held and left out here too.
  for (const [key, h] of Object.entries(theirs.held ?? {})) mine.held[key] ??= h;
  mine.left = leftWith(mine.left, theirs.left ?? []);
}

/** Choices left out, with more of them: each once, the oldest going first past MAX_LEFT. */
const leftWith = (left: readonly string[], more: readonly string[]) => [...new Set([...left, ...more])].slice(-MAX_LEFT);

/** A set of row ids (each with its version) as one short text, the same whatever their order. */
const digest = (ids: readonly string[]) => rowId([...ids].sort().join(","));

/** A row held, as a member's summary names it: its id and the version of the add its fields are from. */
const held = (id: string, version: number | undefined) => `${id}:${version ?? 0}`;

/** A held add's row, read by the kind as it is now. */
const remoteRowOf = (h: HeldAdd, kind: KindSpec) => (h?.m?.payload?.t === "add" ? remoteRow(h.m.payload.r, kind.fields, new Date(h.at)) : { error: "" });

const ROW_FIELD_SET = new Set<string>(ROW_FIELDS);
const contentCache = new WeakMap<Row, string>();

/** A row as it travels: its own fields, never the ones Gizmo keeps. */
function travelling(row: Row): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(row)) if (!ROW_FIELD_SET.has(k)) out[k] = row[k];
  return out;
}

/** What a row holds as it travels, as one short text: a change to any of its fields changes it. */
function contentOfRow(row: Row): string {
  let cached = contentCache.get(row);
  if (cached === undefined) {
    cached = rowId(stableJson(travelling(row)));
    contentCache.set(row, cached);
  }
  return cached;
}

/** Rows a member may lack from one writer: what this vault holds of them (a digest), and each one's message, ready to send again. */
interface CatchUp {
  /** Where its resends are kept beside the member's: "" for this vault's own rows, else the guest page's writer. */
  key: string;
  writer: string;
  mine: string;
  size: number;
  batch: () => (() => Promise<boolean>)[];
}

export interface SharesHost {
  granted(entry: AppEntry): boolean;
  say(message: string): void;
  /** The rows a kind holds for a choice it lacks changed: what Next asks about them may have. */
  heldChanged?(entry: AppEntry): void;
}

export class Shares {
  private env: BackgroundEnv;
  private host: SharesHost;
  private state: Promise<{ kinds: Record<string, KindState> }> | undefined;
  private saved = "";
  private saving: Promise<void> = Promise.resolve();
  private keys = new Map<string, Promise<{ keys: KindKeys; signer: Signer }>>();
  private working = new Map<string, { done: Promise<void>; again: boolean; read: boolean }>();
  /** What was told once for each kind, so a lasting problem isn't told on every run. */
  private told = new Map<string, string>();
  /** The writers whose rows were left out and told so, by kind: told once a session. */
  private warned = new Set<string>();
  /** Whether this device ran as the runner when last asked: one that becomes it again reads what the others kept meanwhile. */
  private runner = false;
  /** Last completed push state per kind path, to skip scanning unchanged ledgers when nothing is due. */
  private pushed = new Map<string, { version: number; peersAt: number; full: boolean }>();

  constructor(env: BackgroundEnv, host: SharesHost) {
    this.env = env;
    this.host = host;
  }

  /** What this vault decided about each writer of a kind. */
  writers(kindPath: string): Record<string, WriterRecord> {
    return this.env.writers?.(kindPath) ?? {};
  }

  /**
   * Reads the relay and sends what waits, for a shared kind this device may share: only where
   * background work runs, once the kind is allowed and its secret holds a key. Asked again while it
   * runs, it runs once more after, reading the relay then if either asked to. Never rejects.
   */
  run(entry: AppEntry, read = true): Promise<void> {
    const kind = entry.spec.kind;
    if (!this.env.runsBackground()) {
      this.runner = false;
      return Promise.resolve();
    }
    if (!this.runner) {
      this.runner = true;
      if (!this.working.size) this.state = undefined;
    }
    if (!kind?.share || !this.host.granted(entry)) return Promise.resolve();
    const busy = this.working.get(entry.path);
    if (busy) {
      busy.again = true;
      busy.read ||= read;
      return busy.done;
    }
    const job = { again: false, read, done: Promise.resolve() };
    job.done = (async () => {
      try {
        do {
          const reads = job.read;
          job.again = false;
          job.read = false;
          await this.once(entry, kind, reads).catch(() => {});
        } while (job.again);
      } finally {
        this.working.delete(entry.path);
      }
    })();
    this.working.set(entry.path, job);
    return job.done;
  }

  private async once(entry: AppEntry, kind: KindSpec, read: boolean): Promise<void> {
    const share = kind.share!;
    const secret = this.env.data.host.secret(share.secret);
    const id = readIdentity(secret);
    if (!id) {
      this.tellOnce(entry.path, "key", secret ? `${entry.name}: the secret ${share.secret} doesn't hold a key for sharing; copy the key from a device that shares ${entry.name} (“Invite to a kind”, Copy key) and paste it with “Invite to a kind” on this one`
        : `${entry.name}: nothing is shared from this device until the secret ${share.secret} holds the kind's key; if another device shares ${entry.name}, copy its key there (“Invite to a kind”, Copy key) and paste it with “Invite to a kind” here`);
      return;
    }
    const { keys, signer } = await this.keysOf(secret!, id);
    const states = await this.load();
    const st = (states.kinds[entry.path] ??= fresh());
    const now = this.env.now().getTime();
    if (st.next > now) return;
    // Choices left out on a device whose Next asked about rows held here (see heldView): refused here too from now on.
    for (const other of await this.others()) st.left = leftWith(st.left, other[entry.path]?.left ?? []);
    const relay = ntfyRelay(share.relay, (url, headers, init) => this.env.data.host.fetch(url, headers, init));
    try {
      // Held rows that fit the kind now (a choice was added) are taken in without reading the relay.
      if (read || Object.values(st.held).some((h) => "row" in remoteRowOf(h, kind))) await this.pull(entry, kind, keys, signer, st, relay, read);
      await this.push(entry, kind, keys, signer, st, relay);
      if (st.fails >= 3) this.host.say(`${entry.name}: ${share.host} answers again; what waited here is going out`);
      st.fails = 0;
      st.next = 0;
      this.told.delete(`${entry.path}\nrelay`);
    } catch (e) {
      st.fails++;
      st.next = now + Math.min(60, 2 ** st.fails) * 60_000;
      if (st.fails >= 3) this.tellOnce(entry.path, "relay", `${entry.name}: couldn't reach ${share.host} (${(e as Error).message}); rows are kept here and go when it answers`);
    } finally {
      this.save();
    }
  }

  private keysOf(secret: string, id: NonNullable<ReturnType<typeof readIdentity>>): Promise<{ keys: KindKeys; signer: Signer }> {
    let k = this.keys.get(secret);
    if (!k) {
      k = (async () => ({ keys: await kindKeys(id.key), signer: await signerOf(id.sign, id.name) }))();
      this.keys.set(secret, k);
    }
    return k;
  }

  /** Reads what the relay holds after the cursor, unless `read` is false: counts from members, rows to take in, and the rows held before. */
  private async pull(entry: AppEntry, kind: KindSpec, keys: KindKeys, signer: Signer, st: KindState, relay: Relay, read = true): Promise<void> {
    const got = read ? await relay.poll(keys.topic, st.cursor) : [];
    const now = this.env.now();
    const writers = this.writers(entry.path);
    const accepted = (w: string) => writers[w]?.state === "accepted";
    const opened: Opened[] = [];
    for (const m of got) {
      const o = await open(m.text, keys.topic, keys);
      if ("error" in o) {
        st.ignored++;
        continue;
      }
      opened.push(o);
      // A guest page this vault made: what it sent is kept as it came, to send again to a member who missed it.
      if (o.payload.t === "add" && o.kid === o.writer && writers[o.writer]?.guest && accepted(o.writer)) {
        const kept = (st.guests[o.writer] ??= {});
        if (kept[o.payload.id] === undefined) {
          kept[o.payload.id] = m.text;
          const ids = Object.keys(kept);
          for (const old of ids.slice(0, Math.max(0, ids.length - MAX_GUEST_KEPT))) delete kept[old];
        }
      }
    }
    // Only members this vault accepted are caught up: anyone with the key can make new keys and say anything.
    for (const o of opened) {
      if (o.payload.t === "have" && o.writer !== signer.writer) st.peers[o.writer] = { c: o.payload.c, at: now.getTime() };
    }
    const peers = Object.entries(st.peers).filter(([w]) => accepted(w) && !writers[w]?.guest).sort(([, a], [, b]) => b.at - a.at).slice(0, MAX_PEERS);
    st.peers = Object.fromEntries(peers);
    for (const key of Object.keys(st.resend)) if (!st.peers[key.split("\n")[0]]) delete st.resend[key];
    const deps = this.env.actionDeps(entry.path, entry.dataPath, "share");
    const capped = new Set<string>();
    // Anyone with the key can make new signing keys: writers not accepted share one hour's allowance too.
    const may = (w: string) => (accepted(w) || this.mayTake(st, "*", now.getTime())) && this.mayTake(st, w, now.getTime());
    const before = this.stillHeld(st, opened, now.getTime());
    let heldNow: Record<string, HeldAdd> = {};
    // Only an accepted writer's rows wait for a choice: anyone with the key could make the person asked about a stranger's.
    // A row with a choice the person left out stays out with nothing said: they chose so already.
    const hold = (m: Opened, lacks: Lack[]) => {
      if (!accepted(m.writer)) return false;
      if (lacks.some((l) => st.left.includes(leftKey(l)))) return true;
      const key = heldKey(m);
      const had = heldNow[key] ?? before[key];
      if (!had || versionOf(had.m) <= versionOf(m)) heldNow[key] = { m, lacks, at: had?.at ?? now.getTime() };
      return true;
    };
    // Held adds go first, so a newer message of the same row read now counts over one held.
    const take = () => {
      heldNow = {};
      return ingest(storeOf(deps), kind, [...Object.values(before).map((h) => h.m), ...opened], {
        self: signer.writer, now, writers: (w) => writers[w]?.state, name: (w) => writers[w]?.name, versions: st.seen,
        may: (w) => may(w) || void capped.add(w) || false, hold,
      });
    };
    // Rows that changed under the write are read again at once; if that happens twice, the cursor
    // stays where it was and the relay gives the same messages on the next run.
    const first = await take();
    const r = first.retry ? await take() : first;
    // A held add that fits now but that its writer's hourly cap stopped stays held: it comes in on a later run.
    const taken = new Set(r.done.flatMap((d) => (d.edit.op === "add" ? [d.edit.id] : [])));
    const stopped = Object.entries(before).filter(([key, h]) => !heldNow[key] && capped.has(h.m.writer) && "row" in remoteRowOf(h, kind)
      && !taken.has(remoteRowId(h.m.writer, h.m.payload.t === "add" ? h.m.payload.id : "")));
    // Nothing written, nothing taken in: what was held stays held.
    const kept = Object.entries(r.retry ? { ...before, ...heldNow } : { ...Object.fromEntries(stopped), ...heldNow }).sort(([, a], [, b]) => b.at - a.at);
    const was = Object.keys(st.held).sort().join("\n");
    st.held = Object.fromEntries(kept.slice(0, MAX_HELD));
    if (Object.keys(st.held).sort().join("\n") !== was) this.host.heldChanged?.(entry);
    for (const w of capped) {
      const name = opened.find((o) => o.writer === w)?.name ?? "a writer";
      const who = st.hour[w]?.[1] === MAX_PER_HOUR ? name : "people you haven't accepted";
      this.tellOnce(`${entry.path}\n${who}`, `cap ${Math.floor(now.getTime() / HOUR)}`, `${entry.name}: more than ${MAX_PER_HOUR} rows from ${who} this hour; the rest come when they're sent again`);
    }
    if (got.length && !r.retry) st.cursor = got[got.length - 1].id;
    if (r.done.length) {
      const names = [...new Set(r.done.filter((d) => d.edit.op === "add" || (d.edit.op === "set" && d.edit.field !== "matched")).map((d) => (typeof d.row.by === "string" ? d.row.by : "someone")))];
      const changes: Change[] = r.done.map((d) => d.edit.op === "set"
        ? { kind: "row-edited", path: deps.dataPath, list: kind.name, row: d.row, field: d.edit.field, from: d.from, to: d.edit.value, ...(d.event && { event: d.event }) }
        : { kind: "row-added", path: deps.dataPath, list: kind.name, row: d.row, ...(d.event && { event: d.event }) });
      const rows = (n: number) => `${n} ${n === 1 ? "row" : "rows"}`;
      const parts = [
        ...(r.added.length ? [`took in ${rows(r.added.length)}`] : []),
        ...(r.changed.length ? [`changed ${rows(r.changed.length)}`] : []),
        ...(r.dismissed.length ? [`set aside ${r.dismissed.length} taken back`] : []),
        ...(r.restored.length ? [`counted ${rows(r.restored.length)} again`] : []),
      ];
      if (parts.length) await deps.log?.(`${parts.join(", ")} from ${names.join(", ")}`.replace(/^./, (c) => c.toUpperCase()), changes);
    }
    // A writer whose rows don't fit is told once a session, not at every read.
    const told = r.refused.filter((_, i) => !this.warned.has(`${entry.path}\n${r.refusedFrom[i]}`));
    for (const w of r.refusedFrom) this.warned.add(`${entry.path}\n${w}`);
    if (told.length) this.host.say(`${entry.name}: left out ${told[0]}${told.length > 1 ? `, and ${told.length - 1} more` : ""}`);
  }

  /**
   * The adds held for a kind, to give again: not those whose writer took the row back or changed it
   * since (read now, or kept in `seen`), nor those held longer than HELD_MS.
   */
  private stillHeld(st: KindState, opened: readonly Opened[], now: number): Record<string, HeldAdd> {
    const newest = new Map<string, number>();
    for (const o of opened) if (o.payload.t !== "have") newest.set(heldKey(o), Math.max(newest.get(heldKey(o)) ?? -1, versionOf(o)));
    const out: Record<string, HeldAdd> = {};
    for (const [key, h] of Object.entries(st.held)) {
      if (h?.m?.payload?.t !== "add" || !Array.isArray(h.lacks) || now - h.at > HELD_MS) continue;
      const seen = st.seen[remoteRowId(h.m.writer, h.m.payload.id)];
      if ((seen !== undefined && Math.abs(seen) >= versionOf(h.m)) || (newest.get(key) ?? -1) > versionOf(h.m)) continue;
      out[key] = h;
    }
    return out;
  }

  /**
   * The choices a shared kind's held rows use that the kind still lacks, one for each, with the
   * names of their writers as this vault knows them: on every device, from the rows the device that
   * runs background work holds (see heldView).
   */
  async heldChoices(entry: AppEntry): Promise<HeldChoice[]> {
    const kind = entry.spec.kind;
    if (!kind?.share) return [];
    const st = await this.heldView(entry.path);
    if (!st) return [];
    const writers = this.writers(entry.path);
    const by = new Map<string, HeldChoice>();
    for (const h of Object.values(st.held)) {
      if (writers[h.m.writer]?.state !== "accepted") continue;
      for (const l of h.lacks) {
        const type = kind.fields[l.field];
        // A choice the kind has now, or a field that isn't a choice any more, asks nothing: the row is taken in next.
        if (!Array.isArray(type) || type.some((c) => String(c) === String(l.value)) || st.left.includes(leftKey(l))) continue;
        const c = by.get(leftKey(l)) ?? { field: l.field, value: l.value, names: [], rows: 0, since: h.at };
        const name = writers[h.m.writer]?.name ?? plainName(h.m.name);
        if (!c.names.includes(name)) c.names.push(name);
        c.rows++;
        c.since = Math.min(c.since, h.at);
        by.set(leftKey(l), c);
      }
    }
    return [...by.values()];
  }

  /**
   * Leaves out a shared kind's rows that use a choice it lacks, those held and those to come: how
   * many held rows that refused. Kept in this device's file, where the runner reads it (see once).
   */
  async leaveOut(entry: AppEntry, field: string, value: string | number): Promise<number> {
    const key = leftKey({ field, value });
    const uses = (h: HeldAdd) => h.lacks.some((l) => leftKey(l) === key);
    const n = Object.values((await this.heldView(entry.path))?.held ?? {}).filter(uses).length;
    const st = ((await this.load()).kinds[entry.path] ??= fresh());
    st.left = [...st.left.filter((k) => k !== key), key].slice(-MAX_LEFT);
    st.held = Object.fromEntries(Object.entries(st.held).filter(([, h]) => !uses(h)));
    this.save();
    return n;
  }

  /**
   * How many of a shared kind's own rows wait to be sent (new or changed since sent), or taken back,
   * as this device's file and the other devices' have it; another device's file may be stale.
   */
  async waiting(entry: AppEntry): Promise<number> {
    const kind = entry.spec.kind;
    if (!kind?.share) return 0;
    const st: KindState = structuredClone((await this.load()).kinds[entry.path] ?? fresh());
    for (const other of await this.others()) if (other[entry.path]) takeIn(st, other[entry.path]);
    const live = new Set<string>();
    let n = 0;
    for (const r of await storeOf(this.env.actionDeps(entry.path, entry.dataPath)).rows(kind.name)) {
      const id = r.writer === undefined && lineOf(r) === "logged" ? rowIdOf(r) : undefined;
      if (id === undefined) continue;
      live.add(id);
      // As push has it: a row sent before its content was kept counts as sent as it is now.
      const sent = (st.sent[id] === "a" || st.sent[id] === "x") && (st.h[id] === undefined || st.h[id] === contentOfRow(r));
      if (!sent) n++;
    }
    for (const [id, s] of Object.entries(st.sent)) if (s === "a" && !live.has(id)) n++;
    return n;
  }

  /** Whether one more row from a writer fits in its hour, counting it when it does. */
  private mayTake(st: KindState, writer: string, now: number): boolean {
    const [start, n] = st.hour[writer] ?? [now, 0];
    const [s, k] = now - start >= HOUR ? [now, 0] : [start, n];
    if (k >= MAX_PER_HOUR) return false;
    st.hour[writer] = [s, k + 1];
    return true;
  }

  /**
   * Sends this vault's rows not sent yet (or logged again since they were taken back), a retract for
   * each sent one no longer logged, what it holds, and rows a member missed.
   */
  private async push(entry: AppEntry, kind: KindSpec, keys: KindKeys, signer: Signer, st: KindState, relay: Relay): Promise<void> {
    const now = this.env.now().getTime();
    const ledger = this.env.data.ledger;
    const versionNow = ledger?.version(entry.dataPath);
    let maxPeerAt = 0;
    let hasPeers = false;
    for (const p of Object.values(st.peers)) {
      hasPeers = true;
      if (p.at > maxPeerAt) maxPeerAt = p.at;
    }
    const prevPush = versionNow !== undefined ? this.pushed.get(entry.path) : undefined;
    if (
      prevPush !== undefined
      && !prevPush.full
      && prevPush.version === versionNow
      && prevPush.peersAt === maxPeerAt
      && st.told !== undefined
      && now - st.told.at < HAVE_EVERY_MS
      && !hasPeers
    ) return;
    const deps = this.env.actionDeps(entry.path, entry.dataPath);
    const rows = await storeOf(deps).rows(kind.name);
    const live = new Map<string, Row>();
    for (const r of rows) {
      if (r.writer === undefined && lineOf(r) === "logged") {
        const id = rowIdOf(r);
        if (id !== undefined) live.set(id, r);
      }
    }
    let budget = MAX_SENDS;
    const post = async (text: string): Promise<boolean> => {
      if (budget <= 0) return false;
      budget--;
      await relay.post(keys.topic, text);
      return true;
    };
    // Each add or take-back of a row gets a version above the last one sent, whatever the clock says.
    const next = (id: string) => Math.max(now, (st.v[id] ?? 0) + 1);
    const version = (id: string) => (st.v[id] = next(id));
    /** Posts a message; "long" when it is too long to post, which is told. */
    const send = async (payload: Payload): Promise<boolean | "long"> => {
      if (budget <= 0) return false;
      const text = await seal(keys.topic, "m", keys.member, signer, payload);
      if (messageBytes(text) > MAX_MESSAGE) {
        this.host.say(`${entry.name}: a row is too long to share (more than 4 KB once sealed); it stays in this vault only`);
        return "long";
      }
      return post(text);
    };
    // A row not sent yet, logged again since it was taken back, or changed since it was sent (or found too long).
    for (const [id, row] of live) {
      if (budget <= 0) break;
      const content = contentOfRow(row);
      // A device of an older Gizmo kept no content of what it sent: taken as sent as it is now.
      if (st.sent[id] === "a" && st.h[id] === undefined) st.h[id] = content;
      if ((st.sent[id] === "a" || st.sent[id] === "x") && st.h[id] === content) continue;
      const r = travelling(row);
      const q = next(id);
      const done = await send({ t: "add", id, r, q });
      if (!done) continue;
      if (done === true) {
        st.sent[id] = "a";
        st.v[id] = q;
      } else {
        // Changed until too long: the others take back the version they hold, as it is here only now.
        if (st.sent[id] === "a") {
          if ((await send({ t: "retract", id, q })) !== true) continue;
          st.v[id] = q;
        }
        st.sent[id] = "x";
      }
      st.h[id] = content;
    }
    for (const [id, s] of Object.entries(st.sent)) {
      if (s !== "a" || live.has(id) || budget <= 0) continue;
      if ((await send({ t: "retract", id, q: version(id) })) === true) st.sent[id] = "r";
    }
    if (budget <= 0) {
      if (versionNow !== undefined) this.pushed.set(entry.path, { version: versionNow, peersAt: maxPeerAt, full: true });
      return;
    }
    // What it holds from each other writer: their rows, how many of them are set aside, and which the rest are, at which versions.
    const holding = new Map<string, { n: number; set: number; ids: string[]; at: string[] }>();
    for (const r of rows) {
      if (typeof r.writer !== "string") continue;
      let h = holding.get(r.writer);
      if (!h) {
        h = { n: 0, set: 0, ids: [], at: [] };
        holding.set(r.writer, h);
      }
      h.n++;
      if (lineOf(r) === "dismissed") h.set++;
      else {
        const rid = rowIdOf(r)!;
        h.ids.push(rid);
        h.at.push(held(rid, st.seen[rid]));
      }
    }
    const counts: Record<string, Holding> = Object.fromEntries([...holding].map(([w, h]) => [w, [h.n, h.set, digest(h.at)]]));
    const said = JSON.stringify(counts);
    if (!st.told || st.told.c !== said || now - st.told.at >= HAVE_EVERY_MS) {
      if ((await send({ t: "have", c: counts })) === true) st.told = { c: said, at: now };
    }
    if (hasPeers) {
      // This vault's own rows, sealed again at their versions; and what each guest page it made sent, as it came.
      const sentLive: string[] = [];
      for (const id of live.keys()) if (st.sent[id] === "a") sentLive.push(id);
      const retracts: string[] = [];
      for (const id of Object.keys(st.sent)) {
        if (st.sent[id] === "r" || (st.sent[id] === "x" && st.v[id] !== undefined)) retracts.push(id);
      }
      let ownBatch: (() => Promise<boolean>)[] | undefined;
      const sources: CatchUp[] = [{
        key: "",
        writer: signer.writer,
        mine: digest(sentLive.map((id) => held(remoteRowId(signer.writer, id), st.v[id]))),
        size: sentLive.length + retracts.length,
        // A take-back to send again: a row no longer logged, or one sent before that became too long.
        batch: () => (ownBatch ??= [...sentLive.slice().reverse(), ...retracts].map((id) => async () => {
          const row = st.sent[id] === "a" ? live.get(id) : undefined;
          const q = st.v[id] ?? version(id);
          return (await send(row ? { t: "add", id, r: travelling(row), q } : { t: "retract", id, q })) === true;
        })),
      }];
      for (const [guest, kept] of Object.entries(st.guests)) {
        const ids = new Set(holding.get(guest)?.ids ?? []);
        const texts = Object.entries(kept).filter(([id]) => ids.has(remoteRowId(guest, id))).map(([, text]) => text);
        let guestBatch: (() => Promise<boolean>)[] | undefined;
        sources.push({
          key: guest,
          writer: guest,
          mine: digest(holding.get(guest)?.at ?? []),
          size: texts.length,
          batch: () => (guestBatch ??= texts.slice().reverse().map((text) => () => post(text))),
        });
      }
      await this.catchUp(st, sources, now);
    }
    if (versionNow !== undefined) this.pushed.set(entry.path, { version: versionNow, peersAt: maxPeerAt, full: budget <= 0 });
  }

  /**
   * A member whose rows from a writer, set aside or not, aren't the rows this vault holds of it gets
   * them again (this vault's own rows and retracts, or what a guest page it made sent), a batch at a
   * time, newest first: what it holds says so by its digest, which counts alone can't (a missed add
   * and a missed retract cancel out). Each batch waits for that member to say what it holds since,
   * and at least CATCH_UP_EVERY_MS; when that didn't change (it set rows aside itself), the next
   * waits twice as long, up to a day.
   */
  private async catchUp(st: KindState, sources: readonly CatchUp[], now: number): Promise<void> {
    for (const [peer, p] of Object.entries(st.peers)) {
      for (const source of sources) {
        const at = source.key ? `${peer}\n${source.key}` : peer;
        const done = st.resend[at];
        const had = p.c[source.writer]?.[2] ?? digest([]);
        if (had === source.mine || !source.size) {
          delete st.resend[at];
          continue;
        }
        if (done && (done.at >= p.at || now - done.at < CATCH_UP_EVERY_MS || (done.had === had && now < done.at + (done.wait ?? 0)))) continue;
        const batch = source.batch();
        const wait = done?.had === had ? Math.min(Math.max(2 * (done.wait ?? 0), HOUR), 24 * HOUR) : 0;
        let i = done ? done.from % batch.length : 0;
        for (let n = 0; n < Math.min(MAX_SENDS, batch.length); n++, i = (i + 1) % batch.length) {
          if (!(await batch[i]())) break;
        }
        st.resend[at] = { at: now, from: i, had, wait };
      }
    }
  }

  private tellOnce(path: string, what: string, message: string): void {
    const key = `${path}\n${what}`;
    if (this.told.get(key) === message) return;
    this.told.set(key, message);
    this.host.say(message);
  }

  private load(): Promise<{ kinds: Record<string, KindState> }> {
    this.state ??= (async () => {
      await this.saving;
      const text = await this.env.shareState?.read().catch(() => undefined);
      this.saved = text ?? "";
      const kinds = kindsIn(text);
      for (const k of Object.values(kinds)) Object.assign(k, { ...fresh(), ...k });
      // A device taking over from another: what that one sent isn't sent again, and the newer of the two goes on.
      for (const other of await this.others()) {
        for (const [path, theirs] of Object.entries(other)) takeIn((kinds[path] ??= fresh()), theirs);
      }
      return { kinds };
    })();
    return this.state;
  }

  /** What the other devices' files keep of each shared kind, as they are now. */
  private async others(): Promise<Record<string, Partial<KindState>>[]> {
    return ((await this.env.otherShareStates?.().catch(() => [])) ?? []).map(kindsIn);
  }

  /**
   * A kind's record with the rows it holds for a choice it lacks: this device's own where it runs
   * background work; elsewhere, where Next asks too, its own with the runner's (and any other
   * device's) read afresh, as the runner holds them now.
   */
  private async heldView(path: string): Promise<KindState | undefined> {
    const mine = (await this.load()).kinds[path];
    if (this.env.runsBackground()) return mine;
    const st: KindState = structuredClone(mine ?? fresh());
    for (const other of await this.others()) if (other[path]) takeIn(st, other[path]);
    st.held = this.stillHeld(st, [], this.env.now().getTime());
    return st;
  }

  private save(): void {
    void this.state?.then((s) => {
      const text = JSON.stringify({ v: 1, kinds: s.kinds });
      if (text === this.saved) return;
      this.saved = text;
      this.saving = this.saving.then(() => this.env.shareState?.write(text)).catch(() => {});
    });
  }

  /** Forgets what a kind's sharing kept on this device (its note is gone). */
  drop(path: string): void {
    this.pushed.delete(path);
    void this.state?.then((s) => {
      if (!s.kinds[path]) return;
      delete s.kinds[path];
      this.save();
    });
  }

  /** Releases cached state when the background stops. */
  clear(): void {
    this.keys.clear();
    this.told.clear();
    this.warned.clear();
    this.pushed.clear();
    this.state = undefined;
    this.runner = false;
  }
}

/**
 * Whether a kind is shared already, so this device must take the key the others use rather than
 * make a new one: rows came in from another vault, this vault decided about a writer of it (it
 * joined, or accepted someone), or another of its devices sent rows of it.
 */
export function sharedAlready(kindPath: string, rows: readonly Row[], writers: Record<string, WriterRecord>, otherStates: readonly string[]): boolean {
  if (rows.some((r) => typeof r.writer === "string") || Object.keys(writers).length) return true;
  return otherStates.some((text) => {
    try {
      const kinds = (JSON.parse(text) as { kinds?: Record<string, { sent?: Record<string, unknown> }> }).kinds;
      return Object.keys(kinds?.[kindPath]?.sent ?? {}).length > 0;
    } catch {
      return false;
    }
  });
}
