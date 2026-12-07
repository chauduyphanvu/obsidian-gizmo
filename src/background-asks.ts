import {
  countedIn, fileRowsAsks, heldChoiceAsks, inOrder, plannedAsks, rhythmAnswer, rhythmAsks, rhythmLine, tomorrow, waitingWriterAsks,
  type Ask, type Choice, type RowChange, type WriterDecision,
} from "./asks.ts";
import { storeOf } from "./actions.ts";
import type { Change, LineEdit } from "./activity.ts";
import type { FiredStore } from "./background-fired.ts";
import { EXPECT_MISSED } from "./background-rhythms.ts";
import type { Shares } from "./background-share.ts";
import type { AppEntry, Background, BackgroundEnv } from "./background.ts";
import { plannedAgain, type CaptureIndex } from "./capture.ts";
import { rowsOf, type Row } from "./data.ts";
import type { Edit } from "./datastore.ts";
import { ASKS_DEP } from "./deps.ts";
import { plannedPanel, type Rhythm, type Window } from "./expect.ts";
import { withChoice } from "./kind-convert.ts";
import { awayFor, leftOut, type Away } from "./away.ts";
import { rowId } from "./ledger.ts";
import { rowIdOf } from "./ledger-store.ts";
import { settlements } from "./match.ts";
import type { Panel } from "./spec.ts";

/** The asks of every allowed app, oldest first, and word when they change. */
export interface AskFeed {
  list(): Ask[];
  /** Calls back on every change; returns what stops it. */
  subscribe(cb: () => void): () => void;
}

/** What working out asks needs of the Background. */
export interface AsksHost {
  apps: ReadonlyMap<string, AppEntry>;
  fired: FiredStore;
  granted: (entry: AppEntry) => boolean;
  evaluate: Background["evaluate"];
  captureIndex: () => CaptureIndex;
  /** Shared kinds' rows held for a choice the kind lacks, and leaving them out. */
  shares: Pick<Shares, "heldChoices" | "leaveOut">;
}

/** Where a skip is kept in `fired`: under no app's path, so editing or pausing an app keeps it. */
const skipKey = (id: string) => `skip:${id}`;

/**
 * Works out what each allowed app asks of the person (see asks.ts), when its data changes and on
 * every tick, and publishes the queue: for the Next window, `source: asks` and the status bar. An
 * ask skipped here stays out of the queue until the next day, across restarts.
 */
export class Asks {
  private env: BackgroundEnv;
  private apps: AsksHost["apps"];
  private fired: FiredStore;
  private granted: AsksHost["granted"];
  private evaluate: AsksHost["evaluate"];
  private captureIndex: AsksHost["captureIndex"];
  private shares: AsksHost["shares"];
  private byApp = new Map<string, Ask[]>();
  /** Until when each skipped ask stays out, by its id. */
  private skips = new Map<string, number>();
  private listeners = new Set<() => void>();
  private shown = "[]";
  /** The app being worked out now, and whether it was asked for again meanwhile. */
  private working = new Map<string, { done: Promise<void>; again: boolean }>();
  private readingSkips: Promise<void> | undefined;
  private batchDepth = 0;
  private dirty = false;

  readonly feed: AskFeed = {
    list: () => this.list(),
    subscribe: (cb) => {
      this.listeners.add(cb);
      return () => this.listeners.delete(cb);
    },
  };

  constructor(env: BackgroundEnv, host: AsksHost) {
    this.env = env;
    this.apps = host.apps;
    this.fired = host.fired;
    this.granted = host.granted;
    this.evaluate = host.evaluate;
    this.captureIndex = host.captureIndex;
    this.shares = host.shares;
  }

  /** Works out an app's asks again; asked again meanwhile, it runs once more after. */
  check(entry: AppEntry): Promise<void> {
    const busy = this.working.get(entry.path);
    if (busy) {
      busy.again = true;
      return busy.done;
    }
    const state = { again: false, done: Promise.resolve() };
    state.done = (async () => {
      try {
        do {
          state.again = false;
          await this.readSkips();
          const asks = await this.compute(entry).catch(() => this.byApp.get(entry.path) ?? []);
          if (this.apps.get(entry.path) !== entry) return;
          this.byApp.set(entry.path, asks);
          this.publish();
        } while (state.again && this.apps.get(entry.path) === entry);
      } finally {
        this.working.delete(entry.path);
      }
    })();
    this.working.set(entry.path, state);
    return state.done;
  }

  /** Coalesces repeated publishes during a multi-app sweep (e.g. tick). */
  beginBatch(): void {
    this.batchDepth++;
  }

  endBatch(): void {
    if (this.batchDepth > 0) this.batchDepth--;
    if (this.batchDepth === 0 && this.dirty) {
      this.dirty = false;
      this.publishNow();
    }
  }

  private async compute(entry: AppEntry): Promise<Ask[]> {
    if (!this.granted(entry)) return [];
    const rules = entry.spec.expect.filter((r): r is Rhythm => r.kind === "rhythm");
    const kind = entry.spec.kind;
    if (!rules.length && !kind) return [];
    const now = this.env.now();
    const zone = this.env.zone?.();
    const files = { appPath: entry.path, dataPath: entry.dataPath, devices: entry.devices };
    const read = async (list: string, extra: Partial<Panel> = {}) =>
      rowsOf(await this.env.data.rawData(list, { view: "table", source: list, ...extra }, files, { ttlMs: 0, now }));
    const out: Ask[] = [];
    if (rules.length) {
      const missed = await read(EXPECT_MISSED);
      const index = this.captureIndex();
      const away = awayFor(this.env.away?.() ?? [], entry.path);
      for (const rule of rules) {
        const counted = await this.rhythmRows(entry, rule);
        if (!counted) continue;
        const { rows, planned } = counted;
        out.push(...rhythmAsks({ path: entry.path, app: entry.name, rule, rows, planned, missed, start: this.lineStart(entry, rule, entry.spec.expected[rule.id].panel, index), index, now, zone, away }));
      }
    }
    if (kind) {
      const rows = await read(kind.name, { lines: "all" });
      out.push(
        ...plannedAsks({ path: entry.path, app: entry.name, list: kind.name, fields: Object.keys(kind.fields), rows, now }),
        ...fileRowsAsks({ path: entry.path, app: entry.name, rows, rule: kind.match }),
        ...(kind.share ? this.writerAsks(entry, rows) : []),
        ...heldChoiceAsks({ path: entry.path, app: entry.name, held: await this.shares.heldChoices(entry) }),
      );
    }
    return out;
  }

  /** The rows a rhythm counts, and its kind's planned rows; undefined while they can't be read. */
  private async rhythmRows(entry: AppEntry, rule: Rhythm): Promise<{ rows: unknown[]; planned: unknown[] } | undefined> {
    const ps = entry.spec.expected[rule.id];
    const r = ps && (await this.evaluate(entry.path, ps));
    if (!r || !("panel" in r)) return undefined;
    const plan = plannedPanel(ps);
    const p = plan && (await this.evaluate(entry.path, plan));
    return { rows: rowsOf(r.rows), planned: p && "panel" in p ? rowsOf(p.rows) : [] };
  }

  /**
   * What a range of away days left out of the queue, by app: in each allowed app it covers, its
   * rhythms' windows the range counts as away that no row met and that would have asked, after the
   * rhythm was first checked (see leftOut); apps with none are left out.
   */
  async leftOut(range: Away): Promise<{ app: string; n: number }[]> {
    const now = this.env.now();
    const zone = this.env.zone?.();
    const out: { app: string; n: number }[] = [];
    for (const path of range.apps) {
      const entry = this.apps.get(path);
      if (!entry || !this.granted(entry)) continue;
      let n = 0;
      for (const rule of entry.spec.expect.filter((r): r is Rhythm => r.kind === "rhythm")) {
        const counted = await this.rhythmRows(entry, rule);
        if (counted) n += leftOut(rule, counted.rows, counted.planned, range, now, zone, await this.fired.firstChecked(`${entry.path}\nexpect:${rule.id}`));
      }
      if (n) out.push({ app: entry.name, n });
    }
    return out.sort((a, b) => a.app.localeCompare(b.app));
  }

  private lineStart(entry: AppEntry, rule: Rhythm, counted: Panel, index: CaptureIndex) {
    const kept = countedIn(counted, entry.path);
    return kept && rhythmLine(rule, kept, entry.path, this.apps.values(), index, this.env.now());
  }

  /**
   * The capture line that logs a missed window of a rhythm, for a push to offer: only one that runs
   * as it stands, with nothing left to type.
   */
  lineFor(entry: AppEntry, rule: Rhythm, w: Window): string | undefined {
    const ps = entry.spec.expected[rule.id];
    if (!ps) return undefined;
    const index = this.captureIndex();
    const answer = rhythmAnswer(this.lineStart(entry, rule, ps.panel, index), w, index, this.env.now());
    return "line" in answer && answer.ready ? answer.line : undefined;
  }

  /** Keeps an ask out of the queue here until the start of tomorrow. */
  async skip(id: string): Promise<void> {
    const until = tomorrow(this.env.now());
    const fired = await this.fired.state();
    fired[skipKey(id)] = { skipped: until };
    this.fired.save();
    this.skips.set(id, until);
    this.publish();
  }

  /** The skips kept, those still running; the rest are dropped. */
  private readSkips(): Promise<void> {
    if (this.readingSkips) return this.readingSkips;
    this.readingSkips = (async () => {
      try {
        const fired = await this.fired.state();
        const now = this.env.now().getTime();
        let gone = false;
        const next = new Map<string, number>();
        for (const [key, value] of Object.entries(fired)) {
          if (!key.startsWith("skip:") || !("skipped" in value)) continue;
          if (value.skipped > now) next.set(key.slice(5), value.skipped);
          else {
            delete fired[key];
            gone = true;
          }
        }
        this.skips = next;
        if (gone) this.fired.save();
      } finally {
        this.readingSkips = undefined;
      }
    })();
    return this.readingSkips;
  }

  /**
   * Answers an ask that changes a row (a planned row that happened), or dismisses one for good (a
   * miss acknowledged, a planned row set aside): one change, kept in the activity log as the person's.
   */
  /** A shared kind's writers waiting to be accepted, each named as its rows name it. */
  private writerAsks(entry: AppEntry, rows: readonly Row[]): Ask[] {
    const decided = this.env.writers?.(entry.path) ?? {};
    const known = new Set(Object.values(decided).map((w) => w.name));
    return waitingWriterAsks({ path: entry.path, app: entry.name, rows, decided: (w) => decided[w] !== undefined, known });
  }

  async settle(ask: Ask, how: "answer" | "dismiss"): Promise<{ ok: boolean; error?: string; entryId?: string; what?: string }> {
    const decision = how === "dismiss" ? ask.refuse : "writer" in ask.answer ? ask.answer.writer : undefined;
    if (decision) return this.decide(ask, decision);
    if (how === "dismiss" && ask.leave) return this.leaveOut(ask, ask.leave);
    if (how === "answer" && "choice" in ask.answer) return this.addChoice(ask, ask.answer.choice);
    const change: RowChange | undefined = how === "dismiss" ? ask.dismiss : "change" in ask.answer ? ask.answer.change : undefined;
    const entry = this.apps.get(ask.path);
    if (!change || !entry) return { ok: false, error: `${ask.app} has nothing to change for that` };
    if (!this.granted(entry)) return { ok: false, error: `Open ${entry.name} once to allow it` };
    const deps = this.env.actionDeps(entry.path, entry.dataPath, "you");
    const store = storeOf(deps);
    const row: Row = change.row;
    // A planned row with again that happened plans the next one, in the same change, as a row that settles it does.
    const next = change.field === "line" && change.value === undefined && row.line === "planned" ? plannedAgain(row, row) : undefined;
    const edits: Edit[] = [
      { op: "set", list: change.list, ref: { id: rowIdOf(row), shown: row }, field: change.field, value: change.value },
      ...(next ? [{ op: "add" as const, list: change.list, row: next, id: rowId(`again\n${rowIdOf(row)}`) }] : []),
    ];
    const done = await store.batch(edits);
    if ("refused" in done) return { ok: false, error: done.refused === "gone" ? "That row is gone" : "That row has changed meanwhile" };
    const [r, added] = done;
    const entryId = await deps.log?.(change.what, [
      { kind: "row-edited", path: store.dataPath, list: change.list, row: r.row, field: change.field, from: row[change.field], to: change.value, ...(r.event && { event: r.event }) },
      ...(added && !added.already ? [{ kind: "row-added" as const, path: store.dataPath, list: change.list, row: added.row, ...(added.event && { event: added.event }), id: rowId(`again\n${rowIdOf(row)}`) }] : []),
    ])?.catch(() => undefined);
    void this.check(entry);
    return { ok: true, entryId, what: change.what };
  }

  /**
   * Accepts a writer of a shared kind, or refuses it: kept for the kind, so its later rows arrive
   * logged or not at all, and the rows it sent so far become logged, or are set aside, in one change.
   */
  private async decide(ask: Ask, d: WriterDecision): Promise<{ ok: boolean; error?: string; entryId?: string; what?: string }> {
    const entry = this.apps.get(ask.path);
    const kind = entry?.spec.kind;
    if (!entry || !kind) return { ok: false, error: `${ask.app} has nothing to change for that` };
    if (!this.env.setWriter) return { ok: false, error: `Accept or refuse ${d.name} in Obsidian` };
    if (!this.granted(entry)) return { ok: false, error: `Open ${entry.name} once to allow it` };
    this.env.setWriter(entry.path, d.writer, { name: d.name, state: d.accept ? "accepted" : "removed", at: this.env.now().getTime() });
    const deps = this.env.actionDeps(entry.path, entry.dataPath, "you");
    const store = storeOf(deps);
    const rows = await store.rows(kind.name);
    const waiting = rows.filter((r) => r.writer === d.writer && r.line === "attested");
    const value = d.accept ? undefined : "dismissed";
    const what = d.accept ? `Accepted rows from ${d.name}` : `Refused rows from ${d.name}`;
    let entryId: string | undefined;
    if (waiting.length) {
      const edits: Edit[] = waiting.map((row) => ({ op: "set", list: kind.name, ref: { id: rowIdOf(row), shown: row }, field: "line", value }));
      // Accepted, they count as logged: each settles the planned row it matches, as a row logged here does.
      const logged = d.accept ? waiting.flatMap((row) => (rowIdOf(row) === undefined ? [] : [{ id: rowIdOf(row)!, row }])) : [];
      for (const { plan, id } of settlements(logged, rows, kind.match)) {
        edits.push({ op: "set", list: kind.name, ref: { id: rowIdOf(plan), shown: plan }, field: "matched", value: id });
        // Its id comes from the row it follows, so two devices settling that row plan one next row.
        const next = plannedAgain(plan, logged.find((l) => l.id === id)!.row);
        if (next) edits.push({ op: "add", list: kind.name, row: next, id: rowId(`again\n${rowIdOf(plan)}`) });
      }
      const done = await store.batch(edits);
      if ("refused" in done) return { ok: false, error: "Those rows have changed meanwhile" };
      entryId = await deps.log?.(what, done.flatMap((x, i): Change[] => {
        const e = edits[i];
        if (e.op === "add") return x.already ? [] : [{ kind: "row-added", path: store.dataPath, list: kind.name, row: x.row, ...(x.event && { event: x.event }), ...(e.id !== undefined && { id: e.id }) }];
        const s = e as Extract<Edit, { op: "set" }>;
        return [{ kind: "row-edited", path: store.dataPath, list: kind.name, row: x.row, field: s.field, from: s.ref.shown[s.field], to: s.value, ...(x.event && { event: x.event }) }];
      }))?.catch(() => undefined) ?? undefined;
    }
    void this.check(entry);
    return { ok: true, entryId, what };
  }

  /**
   * Adds a choice to a field of a shared kind, as kind-convert.ts changes a note: one line of its
   * `fields`, checked by reading the note again, kept in the activity log as the person's change.
   * The kind, read again, takes in the rows that waited for it (see Background.index).
   */
  private async addChoice(ask: Ask, c: Choice): Promise<{ ok: boolean; error?: string; entryId?: string; what?: string }> {
    const entry = this.apps.get(ask.path);
    if (!entry?.spec.kind) return { ok: false, error: `${ask.app} has nothing to change for that` };
    if (!this.env.processText) return { ok: false, error: `Add ${String(c.value)} to ${entry.name} in Obsidian` };
    if (!this.granted(entry)) return { ok: false, error: `Open ${entry.name} once to allow it` };
    const made: { edit?: LineEdit; error?: string } = {};
    const written = await this.env.processText(entry.path, (text) => {
      const r = withChoice(text, c.field, c.value, (yaml) => this.env.data.host.parseYaml(yaml));
      Object.assign(made, r);
      return "error" in r ? text : r.text;
    });
    if (!written) return { ok: false, error: `${entry.name} is gone` };
    if (!made.edit) return { ok: false, error: made.error ?? `${entry.name} has changed meanwhile` };
    const what = `Added ${String(c.value)} to ${c.field} in ${entry.name}`;
    const deps = this.env.actionDeps(entry.path, entry.dataPath, "you");
    const entryId = await deps.log?.(what, [{ kind: "choice-added", path: entry.path, field: c.field, value: c.value, edit: made.edit }])?.catch(() => undefined) ?? undefined;
    return { ok: true, entryId, what };
  }

  /** Leaves out the rows of a shared kind that use a choice it lacks: those held are refused, and later ones too. */
  private async leaveOut(ask: Ask, c: Choice): Promise<{ ok: boolean; error?: string; what?: string }> {
    const entry = this.apps.get(ask.path);
    if (!entry?.spec.kind) return { ok: false, error: `${ask.app} has nothing to change for that` };
    const n = await this.shares.leaveOut(entry, c.field, c.value);
    void this.check(entry);
    return { ok: true, what: `Left out ${n} ${n === 1 ? "row" : "rows"} with ${c.field} ${String(c.value)}` };
  }

  /** Takes an app's asks out of the queue: it's gone, paused or no longer allowed. */
  drop(path: string): void {
    if (this.byApp.delete(path)) this.publish();
  }

  /** The background stopped: nothing is asked, and nobody is told. */
  clear(): void {
    this.byApp.clear();
    this.skips.clear();
    this.listeners.clear();
    this.shown = "[]";
    this.dirty = false;
    this.batchDepth = 0;
  }

  private list(): Ask[] {
    const now = this.env.now().getTime();
    const all: Ask[] = [];
    for (const asks of this.byApp.values()) {
      for (const a of asks) {
        if ((this.skips.get(a.id) ?? 0) <= now) all.push(a);
      }
    }
    return inOrder(all);
  }

  /** Tells the Next window, the status bar and `source: asks` when the queue changed. */
  private publish(): void {
    if (this.batchDepth > 0) {
      this.dirty = true;
      return;
    }
    this.publishNow();
  }

  private publishNow(): void {
    const json = JSON.stringify(this.list());
    if (json === this.shown) return;
    this.shown = json;
    this.env.data.told(ASKS_DEP);
    for (const cb of [...this.listeners]) cb();
  }
}
