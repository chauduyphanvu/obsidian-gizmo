import { stableJson } from "./hash.ts";
import type { Panel } from "./spec.ts";
import { THIS } from "./template.ts";

/**
 * How an app reads in the composed layout: each panel takes a role from its view, and the roles
 * decide where it goes. The answer comes first (number, progress, countdown, text), then the line
 * to add things (button, form), then what waits to be acted on (rows from a file to check, alerts),
 * then the evidence, the workspaces and the records, in the order written. A panel that reads a pick
 * waits for it in a sheet. Nothing in the app's keys changes.
 */
export type Role = "answer" | "verb" | "attention" | "evidence" | "workspace" | "records" | "sheet";

/** Where a panel sits in the composed layout: its role, and its place among the panels of that role. */
export interface Placement {
  role: Role;
  slot: "headline" | "fact" | "meter" | "compose" | "attention" | "flow" | "sheet";
}

/** Each view's role; a view not listed keeps records. */
const ROLES: Record<string, Role | ((p: Panel) => Role)> = {
  number: "answer",
  progress: "answer",
  countdown: "answer",
  text: "answer",
  button: "verb",
  // A form that writes the note's own properties is a place to work, not a line to add things.
  form: (p) => (p.save === THIS ? "workspace" : "verb"),
  line: "evidence",
  bar: "evidence",
  pie: "evidence",
  scatter: "evidence",
  calendar: (p) => (p.layout === "year" ? "evidence" : "workspace"),
  board: "workspace",
  timeline: "workspace",
  timer: "workspace",
  table: "records",
  list: "records",
  checklist: "records",
  // What waits for the person to act on it comes straight after the line to add things.
  alerts: "attention",
  reconcile: "attention",
};

/** A panel's role; `readsSelection`: it reads a name another panel selects, so it waits in the sheet. */
export function roleOf(p: Panel, readsSelection: boolean): Role {
  if (readsSelection) return "sheet";
  const role = ROLES[p.view] ?? "records";
  return typeof role === "function" ? role(p) : role;
}

/** The keys that say what value a number or a progress shows. */
export type ValueKeys = Pick<Panel, "view" | "source" | "where" | "field" | "agg">;

/** The answer panels of one scope, by their index in the list given. */
export interface AnswerGroups {
  /** The panel that leads: the first number, else the first progress, else the first. */
  headline: number | undefined;
  /** The others, in the order written, less the meters. */
  facts: number[];
  /** Each number that has a meter, and the progress drawn as it. */
  meters: Map<number, number>;
}

function valueKey(a: ValueKeys): string {
  return `${a.source ?? ""}\0${a.field ?? ""}\0${typeof a.agg === "string" ? a.agg : ""}\0${stableJson(a.where)}`;
}

/**
 * Groups the answer panels of one scope, given in the order written. A progress over the same value
 * as a number is that number's meter rather than a fact of its own; each number takes the first
 * such progress, and a progress goes to the first number it matches.
 */
export function answerGroups(panels: readonly ValueKeys[]): AnswerGroups {
  const meters = new Map<number, number>();
  const metered = new Set<number>();
  // Index number panels by their ValueKeys signature in O(A) so each progress matches in O(1).
  const byKey = new Map<string, { idxs: number[]; pos: number }>();
  for (let i = 0; i < panels.length; i++) {
    if (panels[i].view !== "number") continue;
    const k = valueKey(panels[i]);
    let q = byKey.get(k);
    if (!q) byKey.set(k, (q = { idxs: [], pos: 0 }));
    q.idxs.push(i);
  }
  for (let i = 0; i < panels.length; i++) {
    if (panels[i].view !== "progress") continue;
    const q = byKey.get(valueKey(panels[i]));
    if (!q || q.pos >= q.idxs.length) continue;
    const n = q.idxs[q.pos++];
    meters.set(n, i);
    metered.add(i);
  }
  let leadNum = -1, leadProg = -1;
  for (let i = 0; i < panels.length; i++) {
    if (metered.has(i)) continue;
    if (leadNum < 0 && panels[i].view === "number") { leadNum = i; break; }
    if (leadProg < 0 && panels[i].view === "progress") leadProg = i;
  }
  const lead = leadNum >= 0 ? leadNum : leadProg >= 0 ? leadProg : panels.length ? 0 : undefined;
  const facts: number[] = [];
  for (let i = 0; i < panels.length; i++) {
    if (i !== lead && !metered.has(i)) facts.push(i);
  }
  return { headline: lead, facts, meters };
}

/** One part of an app laid out on its own: the panels outside any tab, or one tab's. Indices are the app's. */
export interface Scope {
  tab: string | undefined;
  answer: AnswerGroups;
  compose: number[];
  attention: number[];
  flow: number[];
  sheet: number[];
}

/** A panel as the composer needs it: its checked keys, and the names it reads. */
export interface Composable {
  panel: Panel;
  inputs: readonly string[];
}

/**
 * The app as scopes, the panels outside any tab first and then each tab in the order its first
 * panel is written, with every panel's placement. `selections` are the names the app's panels select.
 */
export function compose(panels: readonly Composable[], selections: readonly string[]): { scopes: Scope[]; placements: Placement[] } {
  const selSet = new Set(selections);
  const n = panels.length;
  const roles = new Array<Role>(n);
  const placements = new Array<Placement>(n);
  const byTab = new Map<string | undefined, number[]>();
  const namedTabs: string[] = [];
  let hasUntabbed = false;

  for (let i = 0; i < n; i++) {
    const ps = panels[i];
    let readsSel = false;
    for (let j = 0; j < ps.inputs.length; j++) {
      if (selSet.has(ps.inputs[j])) { readsSel = true; break; }
    }
    const role = roleOf(ps.panel, readsSel);
    roles[i] = role;
    const slot: Placement["slot"] = role === "verb" ? "compose" : role === "attention" ? "attention" : role === "sheet" ? "sheet" : "flow";
    placements[i] = { role, slot };
    const tab = ps.panel.tab;
    let list = byTab.get(tab);
    if (!list) {
      byTab.set(tab, (list = []));
      if (tab === undefined) hasUntabbed = true;
      else namedTabs.push(tab);
    }
    list.push(i);
  }

  const tabs: (string | undefined)[] = hasUntabbed ? [undefined, ...namedTabs] : namedTabs;
  const scopes = tabs.map((tab): Scope => {
    const own = byTab.get(tab)!;
    const answers: number[] = [];
    const composeList: number[] = [];
    const attention: number[] = [];
    const flow: number[] = [];
    const sheet: number[] = [];
    for (let k = 0; k < own.length; k++) {
      const idx = own[k];
      const r = roles[idx];
      if (r === "answer") answers.push(idx);
      else if (r === "verb") composeList.push(idx);
      else if (r === "attention") attention.push(idx);
      else if (r === "sheet") sheet.push(idx);
      else flow.push(idx);
    }
    const local = answerGroups(answers.map((i) => panels[i].panel));
    const answer: AnswerGroups = {
      headline: local.headline === undefined ? undefined : answers[local.headline],
      facts: local.facts.map((i) => answers[i]),
      meters: new Map([...local.meters].map(([numIdx, mIdx]) => [answers[numIdx], answers[mIdx]])),
    };
    if (answer.headline !== undefined) placements[answer.headline].slot = "headline";
    for (const i of answer.facts) placements[i].slot = "fact";
    for (const i of answer.meters.values()) placements[i].slot = "meter";
    return { tab, answer, compose: composeList, attention, flow, sheet };
  });
  return { scopes, placements };
}
