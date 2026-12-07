import { frontmatterOf } from "./bundle.ts";
import type { NoteReader } from "./expand.ts";
import { stableJson } from "./hash.ts";
import { describePermission, permissionsOf } from "./permissions.ts";
import { readSpec, type PanelSpec } from "./spec.ts";

/** What a newer copy of an app does to one of its panels: adds it, takes it out, or changes its keys. */
export interface PanelChange {
  /** The panel's title, else its label, else where it is written ("panel 2"). */
  panel: string;
  change: "added" | "removed" | "changed";
  added: string[];
  removed: string[];
  changed: string[];
}

/** What installing a newer copy over an app would change: its panels, and what it asks to allow. */
export interface UpdatePlan {
  panels: PanelChange[];
  /** What the newer copy asks to allow that the installed one doesn't. */
  gained: string[];
  /** What the installed one asks to allow that the newer copy doesn't. */
  dropped: string[];
}

const titleOf = (ps: PanelSpec) => (typeof ps.template.title === "string" ? ps.template.title : undefined);
const nameOf = (ps: PanelSpec) => titleOf(ps) ?? ps.panel.label ?? (ps.label || "the panel");

/**
 * The newer copy's notes, each link found where the installed copy finds a note of that name, so
 * the paths in panels and permissions compare like with like; what such a note holds is still the
 * newer copy's own. A link only the newer copy finds stays where it finds it.
 */
function whereInstalled(incoming: NoteReader, installed: NoteReader): NoteReader {
  const own = new Map<string, string>();
  return {
    resolve(link, from) {
      const theirs = incoming.resolve(link, from);
      const mine = theirs === undefined ? undefined : installed.resolve(link, from);
      if (theirs === undefined || mine === undefined) return theirs;
      own.set(mine, theirs);
      return mine;
    },
    frontmatter: (path) => incoming.frontmatter(own.get(path) ?? path),
  };
}

/**
 * Compares the app note installed at `path` with a newer copy, each read as it would run there:
 * the newer copy's links through `incomingNotes`, so a kit it uses is the one it comes with, under
 * the installed copy's paths (see whereInstalled). Panels pair by title, else by their place among
 * those left. Only the panels' keys and the permissions are compared; nothing is written.
 */
export function updatePlan(
  installed: string, incoming: string,
  o: { path: string; parse: (yaml: string) => unknown; notes: NoteReader; incomingNotes?: NoteReader },
): UpdatePlan | { error: string } {
  const read = (text: string, notes: NoteReader) => readSpec(frontmatterOf(text, o.parse), { path: o.path, notes })?.spec;
  const was = read(installed, o.notes);
  const now = read(incoming, o.incomingNotes ? whereInstalled(o.incomingNotes, o.notes) : o.notes);
  if (!was || !now) return { error: "one of the two copies doesn't read as an app" };
  const left = [...was.panels];
  const take = (ps: PanelSpec | undefined) => {
    if (ps) left.splice(left.indexOf(ps), 1);
    return ps;
  };
  const byTitle = new Map(now.panels.map((ps) => [ps, take(left.find((w) => titleOf(w) !== undefined && titleOf(w) === titleOf(ps)))]));
  const panels: PanelChange[] = [];
  for (const ps of now.panels) {
    const old = byTitle.get(ps) ?? take(left[0]);
    if (!old) {
      panels.push({ panel: nameOf(ps), change: "added", added: [], removed: [], changed: [] });
      continue;
    }
    const keys = new Set([...Object.keys(old.template), ...Object.keys(ps.template)]);
    const added = [...keys].filter((k) => !Object.hasOwn(old.template, k));
    const removed = [...keys].filter((k) => !Object.hasOwn(ps.template, k));
    const changed = [...keys].filter((k) => Object.hasOwn(old.template, k) && Object.hasOwn(ps.template, k) && stableJson(old.template[k]) !== stableJson(ps.template[k]));
    if (added.length || removed.length || changed.length) panels.push({ panel: nameOf(ps), change: "changed", added, removed, changed });
  }
  for (const ps of left) panels.push({ panel: nameOf(ps), change: "removed", added: [], removed: [], changed: [] });
  const asksBefore = permissionsOf(was, o.path);
  const asksNow = permissionsOf(now, o.path);
  return { panels, gained: asksNow.filter((p) => !asksBefore.includes(p)), dropped: asksBefore.filter((p) => !asksNow.includes(p)) };
}

/** The plan in words, a line each: the panels, then what it would ask to allow and no longer ask. */
export function updateLines(plan: UpdatePlan): string[] {
  const keys = (what: string, ks: string[]) => (ks.length ? [`${what} ${ks.join(", ")}`] : []);
  return [
    ...plan.panels.map((c) => {
      if (c.change === "added") return `Adds the panel “${c.panel}”`;
      if (c.change === "removed") return `Takes out the panel “${c.panel}”`;
      return `“${c.panel}”: ${[...keys("changes", c.changed), ...keys("adds", c.added), ...keys("takes out", c.removed)].join("; ")}`;
    }),
    ...plan.gained.map((p) => `Asks to allow: ${describePermission(p)}`),
    ...plan.dropped.map((p) => `No longer asks: ${describePermission(p)}`),
  ];
}
