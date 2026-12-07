import type { Row } from "../data.ts";
import { fileDep, folderDep } from "../deps.ts";
import { RESERVED, kindName, resolveList } from "../store.ts";
import { ROW_FIELDS, keptLines, lineAt, lineOf } from "../kind.ts";
import { rowIdOf } from "../ledger-store.ts";
import { ROW_INDEX, isWhatIf } from "../row-marks.ts";
import { toTime } from "../time.ts";
import { copyRow } from "../data.ts";
import { logFolder } from "../ledger.ts";
import type { SourceDef } from "./types.ts";
import { isPlainObject } from "../keys.ts";


/** Copies, so the rows in the metadata cache are never changed; their place kept, not enumerable, so rows still compare and serialise as typed. */
function placed(list: unknown[]): unknown[] {
  return list.map((r, i) => (isPlainObject(r) ? Object.defineProperty(copyRow(r), ROW_INDEX, { value: i }) : r));
}



const filled = (v: unknown) => v !== undefined && v !== null && v !== "";

/** The field a stopwatch's row keeps while its session runs (see startSession in actions.ts); Stop takes it out. */
export const RUNNING = "running";

/** Whether a saved row is a stopwatch's session still running, which nothing counts until it stops. */
export function isOpenRow(row: unknown): boolean {
  return isPlainObject(row) && row[RUNNING] === true;
}

/** A list without its sessions still running; the same list when none is. */
function closed(value: unknown): unknown {
  return Array.isArray(value) && value.some(isOpenRow) ? value.filter((r) => !isOpenRow(r)) : value;
}

/**
 * A kind's rows on the lines `lines` keeps (every row for `all`), a planned row's line read at `at`
 * when shown ahead (see lineAt). A row that a logged row settled or pairs with (its `matched` names
 * that row) is left out where the logged line is kept too, since that row stands for it. A planned
 * row a logged row settled holds that row's `at` and fields in `settled`, so a panel can compare
 * what was planned with what happened.
 */
function onLines(rows: readonly unknown[], lines: string | string[] | undefined, at?: number): unknown[] {
  const kept = keptLines(lines);
  const withLogged = kept !== undefined && [lines ?? "logged"].flat().includes("logged");
  let logged: Map<string, Row> | undefined;
  const out: unknown[] = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (!isPlainObject(r)) {
      if (!kept) out.push(r);
      continue;
    }
    if (kept && !kept.keeps(r, at)) continue;
    const line = lineOf(r);
    if (line === "logged" || !filled(r.matched)) {
      out.push(r);
      continue;
    }
    if (withLogged) continue;
    if (line === "planned") {
      if (!logged) {
        logged = new Map<string, Row>();
        for (let j = 0; j < rows.length; j++) {
          const item = rows[j];
          const id = isPlainObject(item) && lineOf(item) === "logged" ? rowIdOf(item) : undefined;
          if (id !== undefined) logged.set(id, item as Row);
        }
      }
      const by = logged.get(String(r.matched));
      if (by) {
        const settled: Row = {};
        for (const [k, v] of Object.entries(by)) if (!ROW_FIELDS.includes(k)) settled[k] = v;
        out.push(Object.assign(copyRow(r), { settled }));
        continue;
      }
    }
    out.push(r);
  }
  return out;
}

/**
 * In a what-if, the rows as they are at `now`: of a kind's, those on the lines `lines` keeps then
 * (see onLines), a planned row whose time has come being on the logged line; of an app's own list,
 * all but the what-if rows dated after it.
 */
function happenedBy(value: unknown, now: number, kind: boolean, lines: string | string[] | undefined): unknown {
  if (!Array.isArray(value)) return value;
  if (kind) {
    const kept = onLines(value, lines, now);
    // A copy on the logged line has no `line`, so a formula that reads it agrees with `lines`.
    return kept.map((r) => {
      if (!isPlainObject(r) || lineAt(r, now) === lineOf(r)) return r;
      const logged = copyRow(r);
      delete logged.line;
      return logged;
    });
  }
  const toCome = (r: unknown) => isPlainObject(r) && isWhatIf(r) && (toTime(r.at) ?? -Infinity) > now;
  return value.some(toCome) ? value.filter((r) => !toCome(r)) : value;
}

/**
 * Any other text names a list in the data note or the app note. A kind's rows are read here too,
 * whichever app asks (see kind.ts): of those, only the lines the panel's `lines` keeps, logged rows
 * unless it says (see onLines), so whatever reads a panel's rows (its pipeline, rules, alerts,
 * replay) sees the same.
 */
export const list: SourceDef = {
  id: "list",
  matches: () => true,
  validate: (p) => (RESERVED.includes(p.source!) ? [`source can't use "${p.source}", which names part of the app`] : []),
  permissions: () => [],
  deps: (_p, files) => [fileDep(files.dataPath), fileDep(files.appPath), folderDep(logFolder(files.dataPath)), ...(files.devices ? [folderDep(files.devices)] : [])],
  // One copy per version of the notes, shared by every panel and the background: nothing
  // downstream changes a loaded row or list in place.
  load: (p, files, layer, opts) => {
    const ledger = layer.ledger;
    const ahead = layer.ahead !== undefined;
    const kind = kindName(layer.host.frontmatter(files.appPath)) === p.source;
    // Ahead, a planned row's line depends on the time each reader reads at, so lines are kept after the shared copy.
    const early = kind && !ahead ? keptLines(p.lines) : undefined;
    // Only a stopwatch, whose session it is, sees a row still running: no count, sum, streak or alert does.
    const open = p.view === "timer";
    const pick = (value: unknown) => {
      const lined = kind && !ahead && Array.isArray(value) ? onLines(value, p.lines) : value;
      return open ? lined : closed(lined);
    };
    const key = `list\n${files.dataPath}\n${files.appPath}\n${p.source}${early ? `\n${early.key}` : kind && !ahead ? "\nall" : ""}${open ? "\nopen" : ""}`;
    if (ledger) {
      const devices = files.devices;
      layer.noteApp(files.dataPath, files.appPath, devices);
      const loaded = layer.kept(key, [files.dataPath, files.appPath, `${logFolder(files.dataPath)}/`, ...(devices ? [`${devices}/`] : [])], async () => {
        const old = devices ? layer.deviceNotes(devices) : [];
        const state = await ledger.state(files.dataPath, layer.host.frontmatter(files.appPath) ?? {}, old);
        // Shared with every reader: rows carry their ids, and nothing downstream changes them in place.
        const rows = state.lists.get(p.source!)?.rows;
        if (rows) return pick(rows);
        const ticked = state.ticked.get(p.source!);
        if (ticked) return [...ticked];
        const value = resolveList(p.source!, layer.host.frontmatter(files.dataPath), layer.host.frontmatter(files.appPath) ?? {});
        // In the past, a list its events hadn't started was empty; what the note holds now came later.
        return layer.at !== undefined && Array.isArray(value) ? [] : pick(value);
      });
      return ahead ? loaded.then((value) => happenedBy(value, opts.now.getTime(), kind, p.lines)) : loaded;
    }
    return layer.kept(key, [files.dataPath, files.appPath], () => {
      const value = resolveList(p.source!, layer.host.frontmatter(files.dataPath), layer.host.frontmatter(files.appPath) ?? {});
      return Array.isArray(value) ? pick(placed(value)) : value;
    });
  },
};
