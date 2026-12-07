/**
 * Why an alert or a rhythm told, or didn't: its condition and whether it holds now, when and where it
 * was last checked, how it tells, and each thing that holds it back, as plain lines. Worked out from
 * what the asking device knows (another device's file may be stale, so what it kept is said "as of"
 * when that device was last heard from); Obsidian and gizmod both say it from here.
 */
import { awayFor, awayText, awayWindow, type Away } from "./away.ts";
import type { Fired } from "./background-fired.ts";
import { metIn, windowAt, type Rhythm } from "./expect.ts";
import { PRIORITY, UNSEEN_MS, runnerOf, type Beat } from "./device.ts";
import { violationText, type Verdict } from "./flows.ts";
import { localeDate } from "./format.ts";
import { isPlainObject } from "./keys.ts";
import type { AppState } from "./map.ts";
import { panelIds, type AppSpec, type PanelSpec } from "./spec.ts";
import { InputRef, InputText, THIS, readRef, refText } from "./template.ts";
import { textOf } from "./text.ts";
import { DAY, periodStart } from "./time.ts";

/** What the asking device knows of one alert or rhythm of an app. */
export interface WatchFacts {
  path: string;
  name: string;
  spec: AppSpec;
  /** The alert's key, `<app path>\n<panel id>`, or a rule's, `<app path>\nexpect:<rule id>`. */
  key: string;
  /** Where the app stands with what it was allowed (see permissionState). */
  state: AppState;
  verdict?: Verdict;
  /** What each device keeps of its alerts and rhythms (its triggers file), by device id; the asking device's as it is now. */
  fired: { device: string; state: Record<string, Fired> }[];
  beats: readonly Beat[];
  /** The asking device's id. */
  me: string;
  away: readonly Away[];
  now: Date;
  /** The zone a rhythm's deadline means (see BackgroundEnv.zone). */
  zone?: string;
  /** The app note's properties, which `$this` reads. */
  note?: Record<string, unknown>;
  /** An alert as worked out now: whether its condition holds and what its panel shows (how many rows match), or why it can't be. */
  reading?: { on: boolean; shown: string; matching?: number } | { error: string };
  /** When this device's background last worked the alert out. */
  checkedAt?: number;
  /** A rhythm's rows as they are now. */
  rows?: readonly unknown[];
  /** Whether gizmod pushes to a phone through ntfy; only gizmod knows. */
  push?: boolean;
  /** gizmod runs on the asking computer, and tells of alerts there in Obsidian's place (see BackgroundEnv.quietAlerts). */
  quiet?: boolean;
}

/** A moment as the status says it: `today at 9:41 AM`, `yesterday at …`, `Dec 3 at …`. */
export function whenText(t: number, now: Date): string {
  const time = localeDate(t, "time-hm", { hour: "numeric", minute: "2-digit" });
  const days = Math.round((periodStart(now.getTime(), "day") - periodStart(t, "day")) / DAY);
  if (days === 0) return `today at ${time}`;
  if (days === 1) return `yesterday at ${time}`;
  if (days === -1) return `tomorrow at ${time}`;
  return `${localeDate(t, "month-day", { month: "short", day: "numeric" })} at ${time}`;
}

/** A key's value as written, with `$this` filled from the note where it has the property. */
function written(v: unknown, note: Record<string, unknown> | undefined): string {
  if (v instanceof InputRef) {
    const filled = v.input === THIS ? readRef(note, v.path) : undefined;
    return filled === undefined || filled === null || filled === "" ? refText(v) : textOf(filled);
  }
  if (v instanceof InputText) return v.parts.map((p) => written(p, note)).join("");
  return String(v);
}

/** The `$this` properties a key reads that the note doesn't have. */
function missingThis(v: unknown, note: Record<string, unknown> | undefined, out: string[] = []): string[] {
  if (v instanceof InputRef) {
    if (v.input === THIS && v.path && (readRef(note, v.path) ?? "") === "" && !out.includes(v.path)) out.push(v.path);
  } else if (v instanceof InputText) v.parts.forEach((p) => missingThis(p, note, out));
  else if (isPlainObject(v)) Object.values(v).forEach((x) => missingThis(x, note, out));
  return out;
}

/** A condition on a field as words: `kp >= 5`, `late is yes`. */
const fieldCondition = (field: string, cond: string) => (/^[<>=!~]/.test(cond) ? `${field} ${cond}` : `${field} is ${cond}`);

/** The device's name, or that of the device asking. */
const nameOf = (beats: readonly Beat[], id: string) => beats.find((b) => b.id === id)?.name ?? "another device";

/**
 * The status of an alert or a rhythm, line by line: what it watches and how it stands now, when it
 * was checked, how it tells, then what holds it back (or that nothing does). Empty when the app has
 * no alert or rhythm by that key.
 */
export function watchStatus(f: WatchFacts): string[] {
  const id = f.key.slice(f.path.length + 1);
  const ruleId = id.startsWith("expect:") ? id.slice("expect:".length) : undefined;
  const rule = ruleId === undefined ? undefined : f.spec.expect.find((r) => r.id === ruleId);
  const rhythm = rule?.kind === "rhythm" ? rule : undefined;
  const ps: PanelSpec | undefined = ruleId !== undefined
    ? (rule?.kind === "state" ? f.spec.expected[rule.id] : undefined)
    : f.spec.panels[panelIds(f.spec.panels.map((p) => p.template)).indexOf(id)];
  if (!rhythm && !ps?.panel.alert) return [];
  const now = f.now.getTime();
  const runner = runnerOf(f.beats, now);
  const runnerWord = `the device that runs background work${runner ? ` (${runner.name})` : ""}`;
  const missing = ps ? missingThis(ps.template.alert, f.note) : [];
  const lines = rhythm ? rhythmLines(f, rhythm) : alertLines(f, ps!, missing.length > 0);

  // How it tells.
  const then = rhythm ? rhythm.then : ps!.panel.then;
  const thenApp = then && then.app.replace(/^\[\[|\]\]$/g, "");
  if (rhythm) lines.push(`When one is missed, ${runnerWord} tells you with a notice.`);
  else lines.push("It tells you with a notice in Obsidian, on each device where Obsidian is open.");
  if (!rhythm && f.quiet) lines.push("On this computer gizmod tells you, so Obsidian here doesn't.");
  const gizmod = f.beats.filter((b) => b.priority === PRIORITY.gizmod).sort((a, b) => b.seen - a.seen)[0];
  if (gizmod) {
    if (f.push === false) lines.push("gizmod pushes nothing to your phone: its ntfy topic (GIZMOD_NTFY_URL) isn't set.");
    else if (f.push) lines.push("gizmod pushes it to your phone through ntfy while gizmod runs background work.");
    else lines.push("gizmod pushes it to your phone while gizmod runs background work, if its ntfy topic is set.");
  }
  if (then && rhythm) lines.push(`It also runs “${then.do}” in ${thenApp} for each one missed.`);
  else if (then) lines.push(`${typeof ps!.panel.alert === "string" ? "When it turns on" : "For each new row that matches"}, ${runnerWord} runs “${then.do}” in ${thenApp}.`);

  // What holds it back.
  const held: string[] = [];
  if (f.state === "paused") {
    const kept = f.fired.map((d) => d.state[`${f.path}\npaused:`]).find((v): v is { paused: number; reason: string } => !!v && "paused" in v);
    held.push(`It is paused: it ${kept?.reason ?? "asks for more than you allowed"}. Open it to allow it.`);
  } else if (f.state === "not-opened") held.push("It isn't allowed yet: open it once and select Allow.");
  else if (f.state === "revoked") held.push("You revoked it: open it to allow it again.");
  else if (f.state === "blocked") {
    const where = ps && (ps.panel.title ?? (ps.label || ps.panel.view));
    const notice = f.verdict?.violations.find((v) => v.to === "a notice" && v.panel === where);
    const first = notice ?? f.verdict?.violations[0];
    if (first) held.push(notice ? `Your data policy stops its notice: ${violationText(notice)}.` : `Your data policy blocks the app: ${violationText(first)}.`);
  }
  if (rhythm) {
    const covering = f.away.find((r) => r.apps.includes(f.path) && r.from <= now && now < r.to);
    if (covering) held.push(`${awayText(covering, f.now)}: a window in away days is neither met nor missed, so no miss is told.`);
  }
  for (const name of missing) held.push(`It reads $this.${name}, and ${f.name} has no ${name} property.`);
  const live = (b: Beat) => now - b.seen < UNSEEN_MS && !b.left;
  if (!runner && f.beats.length && f.beats.every((b) => b.left)) held.push("Background work is off on every device: each one quit Obsidian or turned Gizmo off.");
  else {
    // The device most suited to background work, when it has gone quiet and a less suited one (or none) runs it.
    const best = [...f.beats].sort((a, b) => b.priority - a.priority || b.seen - a.seen)[0];
    if (best && !live(best) && (!runner || runner.priority < best.priority)) {
      held.push(`${best.name}, which runs background work while ${best.priority === PRIORITY.gizmod ? "it runs" : "Obsidian is open on it"}, was last heard from ${whenText(best.seen, f.now)}.`);
    }
  }
  if (!gizmod || !live(gizmod)) held.push(`While Obsidian is closed on every device, nothing checks it: no gizmod has been heard from${gizmod ? ` since ${whenText(gizmod.seen, f.now)}` : ""}.`);
  return [...lines, ...(held.length ? held : ["Nothing holds it back."])];
}

/** An alert's condition and how it stands now, and when it was checked here and elsewhere. */
function alertLines(f: WatchFacts, ps: PanelSpec, missing: boolean): string[] {
  const alert = ps.template.alert;
  const r = f.reading;
  let line: string;
  if (isPlainObject(alert) && !(alert instanceof InputRef) && !(alert instanceof InputText)) {
    const cond = Object.entries(alert).map(([field, c]) => fieldCondition(field, written(c, f.note))).join(", ");
    line = `On for each row where ${cond}`;
    if (r && "on" in r) line += `; ${r.matching ? `${r.matching} ${r.matching === 1 ? "row matches" : "rows match"}` : "no row matches"} now, so it is ${r.on ? "on" : "off"}`;
  } else {
    line = `On when the value is ${written(alert, f.note)}`;
    if (r && "on" in r) line += `; it is ${r.shown} now, so it is ${r.on ? "on" : "off"}`;
  }
  if (r && "error" in r && !missing) line += `; it can't be worked out now: ${r.error}`;
  const out = [`${line}.`];
  out.push(f.checkedAt === undefined ? "It hasn't been checked on this device yet." : `Checked here, on ${nameOf(f.beats, f.me)}, ${whenText(f.checkedAt, f.now)}.`);
  for (const d of f.fired) {
    if (d.device === f.me || !d.state[`${f.key}\ntold`]) continue;
    const beat = f.beats.find((b) => b.id === d.device);
    out.push(`On ${beat?.name ?? "another device"} it was on${beat ? `, as of ${whenText(beat.seen, f.now)}` : ""}.`);
  }
  return out;
}

/** A rhythm's rule, how its window now stands, and how far a device decided it. */
function rhythmLines(f: WatchFacts, rule: Rhythm): string[] {
  const out = [`Expects a row of ${rule.source} by ${rule.byText} each ${rule.every}.`];
  const now = f.now.getTime();
  const w = windowAt(now, rule, f.zone);
  const next = windowAt(w.end, rule, f.zone);
  const due = whenText(w.deadline, f.now);
  if (f.reading && "error" in f.reading) out.push(`Its rows can't be read now: ${f.reading.error}.`);
  else if (f.rows) {
    const met = metIn(f.rows, rule, w, f.now);
    if (!met && awayWindow(awayFor(f.away, f.path), w)) out.push(`The one due ${due} falls in away days; the next is due ${whenText(next.deadline, f.now)}.`);
    else if (met) out.push(`The one due ${due} is done; the next is due ${whenText(next.deadline, f.now)}.`);
    else if (now < w.deadline) out.push(`The one due ${due} has no row yet.`);
    else out.push(`Missed: no row came by ${due}. The next is due ${whenText(next.deadline, f.now)}.`);
  }
  const decided = f.fired
    .map((d) => ({ device: d.device, kept: d.state[f.key] }))
    .flatMap((d) => (d.kept && "decided" in d.kept ? [{ device: d.device, decided: d.kept.decided }] : []))
    .sort((a, b) => b.decided - a.decided)[0];
  if (!decided) out.push("No device has decided it yet.");
  else if (decided.device === f.me) out.push(`This device decided it up to ${whenText(decided.decided, f.now)}.`);
  else {
    const beat = f.beats.find((b) => b.id === decided.device);
    out.push(`${beat?.name ?? "Another device"} decided it up to ${whenText(decided.decided, f.now)}${beat ? `, as of ${whenText(beat.seen, f.now)}` : ""}.`);
  }
  return out;
}
