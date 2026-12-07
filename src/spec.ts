import { readExpect, type Expectation, areRules } from "./expect.ts";
import { POLICY_PATH, isPolicyPath } from "./policy.ts";
import { namesInTemplate, parseDuration, toNumber, type Agg } from "./data.ts";
import { PERIODS, stampParts, type Per } from "./time.ts";
import { computeErrors, fieldPaths, formulaReads, formulaUnit, rowFormula, rowFormulaErrors } from "./formula.ts";
import { unitFormat } from "./units.ts";
import { fnv1a, stableJson } from "./hash.ts";
import { rowsAreNotes, sourceDef } from "./sources/registry.ts";
import { RESERVED, SOURCE_WORDS, appendPath, basename, definitionReason, isApp, isKind, kindName, notePath, runsAsApp, storeTarget } from "./store.ts";
import { ROW_FIELDS, fieldsProblem, kindApp, kindProblem } from "./kind.ts";
import { readShare, type ShareSpec } from "./share.ts";
import { readSeal, type SealSpec } from "./seal.ts";
import { readMatch, type MatchRule } from "./match.ts";
import { readImports, type ImportMap } from "./import.ts";
import {
  InputRef, InputText, NAME, THIS, didYouMean, firstRef, nearMiss, readInputs, readRef, refsIn, resolveInputs, resolveWith, secretIds, stringsIn,
  type InputDef, type InputValue,
} from "./template.ts";
import { namesIn } from "./template.ts";
import {
  Expander, MAX_PANELS, TAKEN, checkVersion, componentParams, panelEntries, readBlocks, readFor, selectOf, typedName,
  type Blocks, type NoteReader, type Produced, type Stage,
} from "./expand.ts";
import type { PipelineKeys } from "./pipeline.ts";
import { COMMON_KEYS, KEY_TYPES, isPlainObject, readFields, readValue, type FieldInfo, type PanelKey } from "./keys.ts";
import { editErrors, editableSource } from "./edit.ts";
import { hasControl } from "./control.ts";
import { CONTROL_PROBLEM, controlKey } from "./permissions.ts";
import { VIEW_DEFS, viewDef } from "./views/registry.ts";
import { aliasShortcut, backgroundKeyErrors, whatIfProblem } from "./alert-keys.ts";
import { elapsedFields, formFields, isFigure, keptFields, typedFields } from "./panel.ts";
import { COLUMN_AGGS, COMPARED, aggColumns } from "./group.ts";
import { comparedColumn, comparesGroups } from "./compare.ts";
import { listed } from "./text.ts";

export { parseDuration };

export interface Panel {
  view: string;
  title?: string;
  tab?: string;
  span?: number;
  source?: string;
  headers?: Record<string, string>;
  pick?: string;
  from?: string;
  /** Which of a kind's rows: `all`, or the lines to read (see kind.ts); logged rows when left out. */
  lines?: string | string[];
  where?: Record<string, string | number | boolean>;
  sort?: string;
  limit?: number;
  group?: string;
  per?: Per;
  x?: string;
  y?: string | string[];
  field?: string;
  /** How rows become one value; grouped, it may be a set of columns, each `<agg> <field>` or `count` (see aggColumns). */
  agg?: Agg | Record<string, string>;
  label?: string;
  unit?: string;
  decimals?: number;
  text?: string;
  item?: string;
  columns?: string[];
  max?: number;
  to?: string;
  minutes?: number;
  fields?: Record<string, string | string[]>;
  items?: string[];
  save?: string;
  append?: string;
  line?: string;
  notify?: string;
  compute?: Record<string, string | number>;
  select?: string;
  action?: string;
  /** A value that was one whole `$reference` keeps what it gave: nothing, or a list of values (see wholeRefs). */
  row?: Record<string, string | number | boolean | null | (string | number | boolean)[]>;
  name?: string;
  template?: string;
  open?: string;
  edit?: string[];
  format?: string | Record<string, string>;
  labels?: Record<string, string>;
  values?: Record<string, Record<string, string>>;
  cells?: Record<string, string>;
  layout?: string;
  compare?: string;
  goal?: number;
  /** true stacks the bars of several y series; a field splits each bar by its values. */
  stack?: boolean | string;
  body?: string | Record<string, unknown>;
  start?: string;
  end?: string;
  shortcut?: string;
  /** A short name for typing this shortcut on a capture line; it also makes the shortcut when there is none. */
  alias?: string;
  pin?: string;
  alert?: string | Record<string, string | number | boolean>;
  /** Another app's shortcut to run after this panel acts, or when its alert turns true. */
  then?: Then;
  /** A sentence about the row picked in the panel, drawn under its rows. */
  detail?: string;
  /** What the panel says when it has no rows, in place of the words its view would use. */
  empty?: string;
  /** With `agg: share`: the rows counted, as a `where`-style map. */
  of?: Record<string, string | number | boolean>;
  /** Internal: the pipelines of the blocks above the one the panel names, root first. */
  upstream?: PipelineKeys[];
  /** Internal: the fields of the nearest block with `fields` up the panel's chain. */
  schema?: Record<string, string | string[]>;
  /** Internal: the values of the `$names` its own `compute` formulas read. */
  vars?: Record<string, unknown>;
  /** Internal: the values of the `$names` the formulas among its `row` values read. */
  rowVars?: Record<string, unknown>;
  /** Internal: where `save` writes, settled from the keys (and the block `save` names) when checked. */
  target?: SaveTarget;
  /** Internal: the types of the fields of the kind, or the block with `fields`, that `save` writes to. */
  targetFields?: Record<string, string | string[]>;
  /** Internal: the secrets typed whole in its source, headers and body; its requests may fill no other. */
  secrets?: string[];
  /** Internal: what its fields (a form's own, and the schema's) say besides their types. */
  fieldInfo?: Record<string, FieldInfo>;
  /** Internal: the kind its `source` links to, settled from the keys when checked. */
  kind?: KindRef;
}

/** A kind a panel reads or saves to: its note, and the name of its rows. */
export interface KindRef {
  path: string;
  name: string;
}

/** `then`: the app (a link or name) and shortcut to run, and the values to fill its form with, as text with `{placeholders}`. */
export interface Then {
  app: string;
  do: string;
  fill?: Record<string, string>;
}

/**
 * Where a panel's `save` writes: a list in the app's data note (or, with `at`, the rows of the kind
 * whose note that is), one new note per save in a folder, or the properties of the note the app
 * sits in (`save: this`; a lens's `scope` is its `for`, which writing there needs permission for).
 */
export type SaveTarget = { kind: "list"; name: string; at?: string } | { kind: "folder"; folder: string } | { kind: "this"; scope?: string };

/** What `save` text names on its own: the note the app sits in, a folder when it ends in a slash (`Books/`), else a list. */
export function saveTarget(save: string): SaveTarget {
  if (save === THIS) return { kind: "this" };
  return save.endsWith("/") ? { kind: "folder", folder: save.replace(/^\/+|\/+$/g, "") } : { kind: "list", name: save };
}

/** One panel of an app, as written and as drawn. */
export interface PanelSpec {
  /** The panel's keys as written; hashing them gives the panel its identity. */
  template: Record<string, unknown>;
  /** The checked keys the panel draws with. */
  panel: Panel;
  /** Where the panel is written, for messages: "panel 2"; empty for a single top-level panel. */
  label: string;
  /** Inputs the panel uses; it is drawn again when one of them changes. */
  inputs: string[];
  /** Panels in a `panels` list are checked strictly; a single top-level panel isn't. */
  strict: boolean;
  /** The note each key was typed in, so a permission can name the component that asks for it. */
  writtenIn: Record<string, string>;
}

/** A stable identity for a panel: its keys as written, plus a counter when two panels are identical. */
export function panelIds(templates: Record<string, unknown>[]): string[] {
  const seen = new Map<string, number>();
  return templates.map((t) => {
    const json = stableJson(t);
    const base = fnv1a(json).toString(36);
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return n === 1 ? base : `${base}-${n}`;
  });
}

export interface AppSpec {
  /** Link or path of the note that holds recorded data, when not the default `<App> data.md`. */
  store?: string;
  /**
   * `devices: split`, from before every device kept its own log: the rows each device kept in a note
   * of its own beside the data note are read in as the app's rows.
   */
  split?: boolean;
  description: string;
  /** `layout:`: panels placed by what they show, in one column (composed), or on the grid of spans as typed. */
  layout: "composed" | "grid";
  panels: PanelSpec[];
  refreshMs?: number;
  inputs: InputDef[];
  /** Names panels select, app-wide: as typed, or `name@<use>` for a component's own. */
  selections: string[];
  /** The app's own data blocks, checked, as typed (`$names` unfilled). */
  blocks: Record<string, Record<string, unknown>>;
  /** Each block that records, as the panel it is read as while the app is closed: `view: table` naming it. */
  recorded: Record<string, PanelSpec>;
  /** The rules under `expect:` (see expect.ts). */
  expect: Expectation[];
  /**
   * Each rhythm and state rule, by id, as the panel it is read as while the app is closed: a table
   * of its source, its `then` and, for a state rule, an alert on `none`. Asked for and checked as panels.
   */
  expected: Record<string, PanelSpec>;
  /** Component notes read while expanding (path → frontmatter), and the names of every `use` link. */
  read: Record<string, unknown>;
  links: string[];
  /** A kind note read as the app that shows it (see readKind). */
  kind?: KindSpec;
}

/** What a kind note says besides its rows' shape as a form: its name, how its rows pair, and the files read into it. */
export interface KindSpec extends KindRef {
  fields: Record<string, string | string[]>;
  match: MatchRule;
  imports: ImportMap[];
  /** Shared with other vaults through a relay (see share.ts): its address and host, and the secret that holds the kind's key. */
  share?: ShareSpec;
  /** Its event logs are sealed (see seal.ts): on this device alone, or also time-stamped by an authority. */
  seal?: SealSpec;
}

/** Where each input starts: its first choice, or today. A search box starts with no value. */
export function startingValues(defs: InputDef[], now: Date): Record<string, InputValue> {
  const out: Record<string, InputValue> = {};
  for (const d of defs) if (d.kind !== "text") out[d.name] = d.kind === "date" ? stampParts(now).date : d.options[0];
  return out;
}

/**
 * The panel with these values filled in, checked. A name the panel reads that has no value yet (a
 * selection nobody made, an empty search box) leaves it `waiting` for that name. A value that can't
 * be used (a secret or a line break in typed text, a row where text goes) is an error, and the
 * panel isn't drawn. A row value that reads nothing is saved empty, and one that reads a list is
 * saved as the list; a header that reads nothing isn't sent.
 */
export function resolvePanel(ps: PanelSpec, values: Readonly<Record<string, unknown>>): { panel?: Panel; errors: string[]; waiting?: string } {
  if (ps.inputs.length === 0) return { panel: ps.panel, errors: [] };
  const waiting = ps.inputs.find((n) => values[n] === undefined);
  if (waiting !== undefined) return { errors: [], waiting };
  const problems: string[] = [];
  const missing = ps.inputs.includes(THIS) ? missingProperty(ps.template, values[THIS]) : undefined;
  if (missing) return { errors: [missing] };
  const template = ps.inputs.includes(THIS) ? absentThis(ps.template, values[THIS]) : ps.template;
  const filled = resolveInputs(template, values, problems) as Record<string, unknown>;
  const checked = wholeRefs(ps.template, filled, problems);
  if (problems.length) return { errors: problems };
  const r = checkFilled(ps.template, checked, ps.strict);
  return r.panel ? { ...r, panel: keepRowTypes(r.panel, ps.template.row, filled.row) } : r;
}

/**
 * `row` and `headers` with each value that was exactly one `$reference` ready to be checked: checking
 * drops the whole key for one value that isn't text, and the panel would save or send something else.
 * A row value that reads nothing, or a list of values, is checked as empty text (keepRowTypes puts back
 * what it read) and a header that reads nothing is left out. A set of keys is added to `problems`, and
 * so is a list where one value goes: a header, or a field of the kind or block the row is saved to,
 * whose rows other apps and devices read as that field's type.
 */
function wholeRefs(t: Record<string, unknown>, filled: Record<string, unknown>, problems: string[]): Record<string, unknown> {
  const out = { ...filled };
  for (const key of ["row", "headers"]) {
    const written = t[key];
    const map = filled[key];
    if (!isPlainObject(written) || !isPlainObject(map)) continue;
    out[key] = Object.fromEntries(Object.entries(map).flatMap(([k, v]): [string, unknown][] => {
      const ref = written[k];
      if (!(ref instanceof InputRef)) return [[k, v]];
      if (v === undefined || v === null) return key === "row" ? [[k, ""]] : [];
      if (typeof v !== "object") return [[k, v]];
      const list = Array.isArray(v) && v.every((x) => ["string", "number", "boolean"].includes(typeof x));
      const typed = isPlainObject(t.targetFields) && Object.hasOwn(t.targetFields, k);
      if (key === "row" && list && !typed) return [[k, ""]];
      const name = `$${typedName(ref.input)}${ref.path ? `.${ref.path}` : ""}`;
      problems.push(`${key}.${k}: ${name} is ${Array.isArray(v)
        ? `a list${list ? `, and ${k} takes one value` : ""}; say which item, e.g. ${name}.0`
        : `a set of keys; say which one, e.g. ${name}.id`}`);
      return [[k, v]];
    }));
  }
  return out;
}

/**
 * Checking makes every `row` value text. A value that was exactly one `$reference` keeps what the
 * reference gave, so a number picked from a row is saved as a number and a list as a list; one that
 * gave nothing is saved as nothing, as a missing `{placeholder}` is.
 */
function keepRowTypes(p: Panel, written: unknown, filled: unknown): Panel {
  if (!p.row || !isPlainObject(written) || !isPlainObject(filled)) return p;
  const typed = Object.keys(written).filter((k) => written[k] instanceof InputRef && k in p.row!);
  if (typed.length === 0) return p;
  return { ...p, row: { ...p.row, ...Object.fromEntries(typed.map((k) => [k, (filled[k] ?? null) as NonNullable<Panel["row"]>[string]])) } };
}

/**
 * A filled template checked, once no value has completed a secret placeholder: text typed beside a
 * literal `{` (`"{$q}"` holding `secret:demo}`) would otherwise name a secret the note never typed.
 */
function checkFilled(template: Record<string, unknown>, filled: Record<string, unknown>, strict: boolean): { panel?: Panel; errors: string[] } {
  const typed = (template.secrets ?? []) as string[];
  for (const key of ["source", "headers", "body"]) {
    if (!stringsIn(filled[key]).flatMap(secretIds).some((id) => !typed.includes(id))) continue;
    const ref = firstRef(template[key]);
    return { errors: [`${ref ? `$${typedName(ref.input)}` : "a value"} can't name a secret`] };
  }
  return checkTemplate(filled, strict);
}

/**
 * Why a panel can't be drawn or told: its alert, or the max a progress measures against, reads a
 * `$this` property the note doesn't have, so it would compare with nothing, or with the default
 * 100. (A `where` on one matches no row; see absentThis.)
 */
function missingProperty(t: Record<string, unknown>, note: unknown): string | undefined {
  for (const key of ["alert", "max"]) {
    let missing: string | undefined;
    resolveWith(t[key], (ref) => {
      if (missing === undefined && ref.input === THIS && ref.path && (readRef(note, ref.path) ?? "") === "") missing = ref.path;
      return "";
    }, []);
    if (missing) return `${key} reads $this.${missing}, and this note has no ${missing} property: add it to the note's properties`;
  }
  return undefined;
}

/** A `where` condition no value meets: a comparison with nothing to compare against. */
const NO_ROW = "< (none)";

/**
 * A `$this` property the note doesn't have fills text as empty; as a `where` condition it matches no
 * row, rather than every row whose field is empty too.
 */
function absentThis(t: Record<string, unknown>, note: unknown): Record<string, unknown> {
  const fix = (keys: Record<string, unknown>): Record<string, unknown> => {
    if (!isPlainObject(keys.where)) return keys;
    const where = Object.entries(keys.where).map(([k, v]) =>
      [k, v instanceof InputRef && v.input === THIS && (readRef(note, v.path) ?? null) === null ? NO_ROW : v]);
    return { ...keys, where: Object.fromEntries(where) };
  };
  const out = { ...fix(t) };
  if (Array.isArray(t.upstream)) out.upstream = (t.upstream as Stage[]).map((s) => ({ ...s, keys: fix(s.keys) }));
  return out;
}

/**
 * Checks a filled template: its typed keys through checkPanel, then the stages expansion added
 * for the blocks above the one it names. A stage's key-level problems drop the key; its other
 * problems stop the panel, as a panel's own do.
 */
function checkTemplate(t: Record<string, unknown>, strict: boolean): { panel?: Panel; errors: string[] } {
  const { upstream, schema, vars, rowVars, target, targetFields, secrets, kept, fieldInfo, kind, ...keys } = t;
  const stageErrors: string[] = [];
  const stages: PipelineKeys[] = [];
  let stopped = false;
  for (const { block, keys: raw } of (upstream ?? []) as Stage[]) {
    const s = readStage(raw);
    stageErrors.push(...[...s.errors, ...s.problems].map((e) => `data.${block}: ${e}`));
    stopped ||= s.problems.length > 0;
    stages.push(s.stage);
  }
  const internal: Partial<Panel> = {};
  if (stages.length) internal.upstream = stages;
  if (schema) internal.schema = schema as Panel["schema"];
  if (vars) internal.vars = vars as Panel["vars"];
  if (rowVars) internal.rowVars = rowVars as Panel["rowVars"];
  if (target) internal.target = target as SaveTarget;
  if (targetFields) internal.targetFields = targetFields as Panel["targetFields"];
  if (secrets) internal.secrets = secrets as string[];
  if (fieldInfo) internal.fieldInfo = fieldInfo as Panel["fieldInfo"];
  if (kind) internal.kind = kind as KindRef;
  const units = computedUnits(internal.fieldInfo, [
    ...((upstream ?? []) as Stage[]).map((s, i) => ({ at: `data.${s.block}: `, compute: stages[i].compute })),
    { at: "", compute: isPlainObject(keys.compute) ? keys.compute as Record<string, string | number> : undefined },
  ]);
  if (units.info) internal.fieldInfo = units.info;
  const r = checkPanel(keys, strict, internal);
  const mixed = r.panel ? mixedUnits(r.panel, stages) : [];
  if (units.errors.length || mixed.length) return { errors: [...r.errors, ...stageErrors, ...units.errors, ...mixed] };
  // Checking makes `row` text; values that were one whole param keep the param's type.
  if (r.panel?.row && isPlainObject(kept)) {
    const row = r.panel.row;
    r.panel.row = { ...row, ...Object.fromEntries(Object.entries(kept).filter(([k]) => k in row)) } as Panel["row"];
  }
  const settled = r.panel ? settledErrors(r.panel, [...((upstream ?? []) as Stage[]).map((s, i) => ({ at: `data.${s.block}: `, compute: stages[i].compute })), { at: "", compute: r.panel.compute }]) : [];
  const errors = [...r.errors, ...stageErrors, ...settled];
  return !r.panel || stopped ? { errors } : { panel: r.panel, errors };
}

/**
 * Units through formulas (see units.ts): each computed column's unit, worked out from the units of
 * the fields its formula reads, stage by stage in the order the columns are typed, and the formulas
 * whose units don't go together. A computed column with a unit shows in it, as a field does.
 */
function computedUnits(info: Panel["fieldInfo"], stages: { at: string; compute?: Record<string, string | number> }[]): { errors: string[]; info?: Panel["fieldInfo"] } {
  const units = new Map(Object.entries(info ?? {}).flatMap(([f, i]) => (i.unit === undefined ? [] : [[f, i.unit] as const])));
  if (!units.size) return { errors: [] };
  const errors: string[] = [];
  const out = { ...info };
  // `settled.amount` is the same field, of the row that settled this one.
  const unitOf = (path: string) => units.get(path.startsWith("settled.") ? path.slice(8) : path);
  for (const s of stages) {
    for (const [name, text] of Object.entries(s.compute ?? {})) {
      const r = formulaUnit(String(text), unitOf);
      if ("error" in r) errors.push(`${s.at}compute.${name}: ${r.error}`);
      else if (r.unit === undefined) units.delete(name);
      else {
        units.set(name, r.unit);
        out[name] = { format: unitFormat(r.unit), ...out[name], unit: r.unit };
      }
    }
  }
  return { errors, info: out };
}

const TOTALS = ["sum", "avg", "min", "max"];

/**
 * A number field whose unit each row says through another field (`unit: {what: {weight: kg, …}}`)
 * can't be added up, averaged or charted across rows in different units. A panel that does needs
 * that other field pinned to one value in a `where`, which also gives the figure its unit, or to
 * group by it. Says each total that would mix units; sets the format of each that is pinned.
 */
function mixedUnits(p: Panel, stages: readonly PipelineKeys[]): string[] {
  const info = p.fieldInfo ?? {};
  const one = typeof p.agg === "string" ? p.agg : undefined;
  const figure = isFigure(p) && p.field !== undefined && TOTALS.includes(one ?? "last");
  const series = p.y === undefined ? [] : [p.y].flat();
  // An agg set's column of a field shows in that field's unit, as the field would.
  const columns = (aggColumns(p) ?? []).filter((c) => c.field !== undefined && c.agg !== "count");
  const read = [...(figure || (isFigure(p) && p.field !== undefined) ? [p.field!] : []), ...series, ...columns.map((c) => c.field!)];
  const errors: string[] = [];
  for (const f of new Set(read)) {
    const by = info[f]?.unitBy;
    if (!by) continue;
    const pinned = [...stages, p].map((s) => s.where?.[by.field]).find((v) => typeof v === "string" && Object.hasOwn(by.units, v)) as string | undefined;
    if (pinned !== undefined) {
      for (const name of [f, ...columns.filter((c) => c.field === f).map((c) => c.name)]) {
        if (p.format === undefined) p.format = { [name]: unitFormat(by.units[pinned]) };
        else if (typeof p.format !== "string" && !Object.hasOwn(p.format, name)) p.format = { ...p.format, [name]: unitFormat(by.units[pinned]) };
      }
      continue;
    }
    const mixes = new Set(Object.values(by.units)).size > 1;
    const column = columns.find((c) => c.field === f && TOTALS.includes(c.agg));
    const totals = series.includes(f) || (figure && p.field === f) || column !== undefined;
    if (!mixes || !totals || p.group === by.field) continue;
    const what = series.includes(f) ? "a chart of" : `the ${column?.agg ?? one ?? "last"} of`;
    errors.push(`${what} ${f} would mix ${[...new Set(Object.values(by.units))].join(", ")}: the unit of ${f} depends on ${by.field}; add where: {${by.field}: ${Object.keys(by.units)[0]}}, or group: ${by.field}`);
  }
  return errors;
}

/**
 * `settled.<field>` in a formula reads the row that settled a planned row of a kind (see onLines in
 * sources/list.ts): only a panel that reads a kind's planned rows, and not its logged ones too, has
 * one, and only with `at` and the kind's fields. Each stage's formulas, told where they are.
 */
function settledErrors(p: Panel, stages: { at: string; compute?: Record<string, string | number> }[]): string[] {
  const out = new Set<string>();
  for (const s of stages) {
    for (const [name, text] of Object.entries(s.compute ?? {})) {
      for (const path of fieldPaths(String(text)) ?? []) {
        if (path !== "settled" && !path.startsWith("settled.")) continue;
        const why = settledProblem(p, path.split(".")[1]);
        if (why) out.add(`${s.at}compute.${name}: ${why}`);
      }
    }
  }
  return [...out];
}

function settledProblem(p: Panel, field: string | undefined): string | undefined {
  if (!p.kind) return "settled is on the planned rows of a kind; this panel's source isn't a kind";
  const fields = ["at", ...Object.keys(p.schema ?? {}).filter((f) => f !== "at")];
  if (field === undefined) return `settled is a row; read one of its fields, e.g. settled.${fields[1] ?? "at"}`;
  if (!fields.includes(field)) {
    const close = nearMiss(field, fields);
    return `settled.${field}: ${basename(p.kind.path)} has no field “${field}”${close === undefined ? `; it has ${listed(fields)}` : ` (did you mean settled.${close}?)`}`;
  }
  const lines = p.lines === undefined ? ["logged"] : [p.lines].flat();
  if (lines.includes("all")) return undefined;
  if (!lines.includes("planned")) return "settled is on planned rows, which this panel doesn't read; add lines: planned";
  if (lines.includes("logged")) {
    return `settled is on a planned row that a logged row settled, which lines: [${lines.join(", ")}] leaves out, as that row stands for it; read lines: planned`;
  }
  return undefined;
}

/** One block's pipeline keys, checked again once its `$names` are filled. */
function readStage(raw: Record<string, unknown>): { stage: PipelineKeys; errors: string[]; problems: string[] } {
  const stage: PipelineKeys = {};
  const errors: string[] = [];
  for (const [key, value] of Object.entries(raw)) {
    const read = key === "vars" ? { value } : readValue(key as PanelKey, value);
    if ("error" in read) errors.push(read.error);
    else (stage as Record<string, unknown>)[key] = read.value;
  }
  return { stage, errors, problems: groupProblems(stage) };
}

function groupProblems(p: PipelineKeys): string[] {
  return [
    ...(p.per && !p.group ? ['"per" needs "group"'] : []),
    ...(p.per && !PERIODS.includes(p.per) ? [`per must be one of ${PERIODS.join(", ")}`] : []),
    ...(p.group === "count" ? ['group can\'t be "count"; every group gets a count'] : []),
  ];
}


export interface SpecResult {
  spec?: AppSpec;
  errors: string[];
  /** The note has an `app:` description but no panel keys yet. */
  empty: boolean;
}

export function isUrl(source: string | undefined): source is string {
  return !!source && sourceDef(source).id === "url";
}

/**
 * Checks one panel. `strict` (panels in a `panels` list) reports keys that are unknown or don't
 * apply to the view; a single panel written at the top level shares the frontmatter with ordinary
 * note properties, so those are ignored there. Key-level problems are reported but still let the
 * panel show; missing or contradictory keys stop it. Messages carry no location prefix.
 * `internal` holds what expansion added (a chain's stages, a schema, a save target); the view's
 * checks see it.
 */
const allowedKeysCache = new Map<string, Set<string>>();
function allowedKeysOf(def: { id: string; keys: readonly string[] }): Set<string> {
  let set = allowedKeysCache.get(def.id);
  if (!set) {
    set = new Set<string>([...COMMON_KEYS, ...def.keys]);
    allowedKeysCache.set(def.id, set);
  }
  return set;
}

export function checkPanel(raw: Record<string, unknown>, strict: boolean, internal: Partial<Panel> = {}): { panel?: Panel; errors: string[] } {
  const def = typeof raw.view === "string" ? viewDef(raw.view) : undefined;
  if (!def) {
    // `veiw: number`: what is wrong is the key, and the view it names is fine.
    const typed = raw.view === undefined ? Object.keys(raw).find((k) => nearMiss(k, ["view"]) !== undefined) : undefined;
    return { errors: [typed === undefined ? viewProblem(raw.view) : `unknown key "${typed}" (did you mean view?)`] };
  }
  const allowed = allowedKeysOf(def);
  const errors: string[] = [];
  const panel: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    const type = KEY_TYPES[key as PanelKey];
    if (!type || !allowed.has(key)) {
      if (strict) errors.push(type ? `"${key}" doesn't apply to ${def.id}` : `unknown key "${key}"${didYouMean(key, allowed)}`);
      continue;
    }
    if (value === null || value === undefined) continue;
    const read = readValue(key as PanelKey, value);
    if ("error" in read) errors.push(read.error);
    else panel[key] = read.value;
  }
  const formulaErrors = panel.compute ? computeErrors(panel.compute as Record<string, string | number>) : [];
  if (formulaErrors.length) {
    errors.push(...formulaErrors);
    delete panel.compute;
  }
  const p = { ...panel, ...internal } as Panel;
  const fieldProblems = settleFields(p);
  // A checklist's save is the list it ticks; anything else may save to a folder.
  if (p.save && def.id !== "checklist") p.target ??= saveTarget(p.save);
  const problems = [
    ...fieldProblems,
    ...schemaDefaults(p, def.keys),
    ...shareDefaults(p, def.keys),
    ...aggSetProblems(p, def.id),
    ...(def.needsSource && !p.source ? [`${def.id} needs a source`] : []),
    ...(def.validate?.(p) ?? []),
    ...(p.source ? sourceDef(p.source).validate?.(p) ?? [] : []),
    ...(p.body !== undefined && !isUrl(p.source) ? ['"body" needs a URL source'] : []),
    ...(p.line && !p.append ? ['"line" needs "append"'] : []),
    ...(p.lines !== undefined && (!p.source || sourceDef(p.source).id !== "kind") ? ['"lines" picks rows of a kind; give it a source that links to a kind, e.g. source: "[[Spend]]"'] : []),
    ...(p.append && isPolicyPath(appendPath(p.append)) ? [`append can't write ${basename(POLICY_PATH)}, your data policy; change it by hand`] : []),
    ...groupProblems(p),
    ...(p.span !== undefined && ![1, 2, 3, 4].includes(p.span) ? ["span must be 1, 2, 3 or 4"] : []),
    ...(p.save && RESERVED.includes(p.save) && p.target?.kind !== "this" ? [`save can't use "${p.save}", which names part of the app`] : []),
    ...(p.save && SOURCE_WORDS.includes(p.save) ? [`save can't use "${p.save}", which names a kind of source`] : []),
    ...(p.target?.kind === "this" && def.id !== "form" ? ["save: this works on a form"] : []),
    ...(p.target?.kind === "folder" && !p.target.folder ? ["save needs a folder before the /, e.g. save: Books/"] : []),
    ...definitionProblems(p, def.id),
    ...rowFormulaProblems(p, def.id),
    ...backgroundKeyErrors(p),
  ];
  if (problems.length) return { errors: [...errors, ...problems] };
  errors.push(...rowTypeErrors(p), ...(def.warn?.(p) ?? []));
  showFields(p);
  return { panel: p, errors };
}

/** Why a panel's `view` isn't a view: the one a typo away from it, else every view there is. */
function viewProblem(view: unknown): string {
  const ids = VIEW_DEFS.map((d) => d.id);
  const close = typeof view === "string" ? nearMiss(view, ids) : undefined;
  return close === undefined ? `view must be one of ${ids.join(", ")}` : `"${String(view)}" isn't a view (did you mean ${close}?)`;
}

/** A key checkPanel found that the panel's view doesn't take, as it says so. */
const NOT_THIS_VIEW = /^"([^"]+)" doesn't apply to [a-z]+$/;

/**
 * An app's problem with a key its panel's view doesn't take, told with the views that do take it
 * (`; it works on line and bar`) when they are a few; a key most views take reads better without
 * the list. Added here, not in checkPanel, whose messages each view's examples spell out.
 */
function withViews(error: string): string {
  const key = NOT_THIS_VIEW.exec(error)?.[1];
  const views = key === undefined ? [] : VIEW_DEFS.filter((d) => d.keys.includes(key)).map((d) => d.id);
  if (views.length === 0 || views.length > 3) return error;
  return `${error}; it works on ${views.length === 1 ? views[0] : `${views.slice(0, -1).join(", ")} and ${views[views.length - 1]}`}`;
}

/**
 * A form's `fields` as plain types: picked from the schema of the block it saves to when they are
 * a list of names, else read as typed, where a field written as a map adds its label, format and
 * default to `fieldInfo` (over the schema's, field by field).
 */
function settleFields(p: Panel): string[] {
  const written = p.fields as unknown;
  if (written === undefined) return [];
  if (Array.isArray(written)) {
    const schema = p.schema;
    // Told here, not again as a form without fields.
    p.fields = {};
    if (!schema) return ["fields as a list names fields of the block the form saves to; save to a block with fields, or give each field a type"];
    const names = written.map(String);
    const missing = names.find((n) => !Object.hasOwn(schema, n));
    if (missing !== undefined) return [`fields: "${missing}" isn't a field of the block it saves to (it has ${Object.keys(schema).join(", ")})`];
    p.fields = Object.fromEntries(names.map((n) => [n, schema[n]]));
    return [];
  }
  const { types, info, errors } = readFields(written as Record<string, unknown>);
  p.fields = types;
  const merged = { ...p.fieldInfo };
  for (const [name, own] of Object.entries(info)) merged[name] = { ...merged[name], ...own };
  if (Object.keys(merged).length) p.fieldInfo = merged;
  return errors;
}

/**
 * What a block's fields give a table that doesn't say: its columns (a note's name, then the fields
 * in the order typed), and with `edit: true` every field among its columns that can be changed.
 */
function schemaDefaults(p: Panel, keys: readonly string[]): string[] {
  if (keys.includes("columns") && p.columns === undefined && p.schema && !p.group) {
    const named = rowsAreNotes(p.source);
    p.columns = [...new Set([...(named ? ["name"] : []), ...Object.keys(p.schema)])];
  }
  if ((p.edit as unknown) !== true) return [];
  const schema = p.schema;
  if (!schema) {
    delete p.edit;
    return ["edit: true needs fields on the block; or list the columns to edit"];
  }
  // A note's name, a computed column and the like are fields a table may show but never write.
  const writable = (f: string) => !editableSource(p) || editErrors(p, [f]).length === 0;
  p.edit = (p.columns ?? Object.keys(schema)).filter((f) => Object.hasOwn(schema, f) && writable(f));
  return p.edit.length ? [] : ["edit: true finds no field of the block among the columns; list the columns to edit"];
}

/**
 * `agg: share` and `of` go together; grouped, each group's share is the `share` column, which a
 * panel naming no series or columns shows.
 */
function shareDefaults(p: Panel, keys: readonly string[]): string[] {
  if (p.of !== undefined && p.agg !== "share") return ['"of" needs agg: share'];
  if (p.agg !== "share") return [];
  if (p.of === undefined) return ["agg: share needs of, e.g. of: {outcome: right}"];
  if (p.group && keys.includes("y") && p.y === undefined) p.y = "share";
  if (p.group && keys.includes("columns") && p.columns === undefined) p.columns = [p.group, "share"];
  return [];
}

/** The views whose groups can show the several columns of an `agg` set. */
const SET_VIEWS = ["table", "bar", "line"];

/**
 * `agg` as a set gives each group one column per name, `count` or an aggregate and a field, e.g.
 * `{readings: count, average: avg value}` (that it needs `group` is the view's to tell). A share
 * stays a panel's one agg, a stack splits one figure, and where the rows' fields are known a field
 * typed wrong is told; columns and series then name its columns.
 */
function aggSetProblems(p: Panel, view: string): string[] {
  const set = aggColumns(p);
  if (!set || !p.group) return [];
  if (!SET_VIEWS.includes(view)) return ["agg as a set works on table, bar and line"];
  if (p.stack !== undefined) return ["stack splits one figure; give agg one word, e.g. agg: sum"];
  const known = knownFields(p);
  const problems = set.flatMap(({ name, agg, field }) => {
    const at = `agg.${name}`;
    if (name === "count") return [`${at}: each group has a count already; give the column another name`];
    if (name === p.group) return [`${at}: ${name} is the group's own column; give the column another name`];
    if (agg === "share" || agg === "streak") return [`${at}: ${agg} works only as the panel's one agg`];
    if (!COLUMN_AGGS.includes(agg as Agg)) {
      const close = nearMiss(agg, COLUMN_AGGS);
      return [`${at}: "${agg}" isn't an aggregate${close === undefined ? "; use count, or sum, avg, min, max, first or last and a field, e.g. avg value" : ` (did you mean ${close}?)`}`];
    }
    if (agg === "count") return field === undefined ? [] : [`${at}: count takes no field`];
    if (field === undefined) return [`${at}: ${agg} needs a field, e.g. ${name}: ${agg} value`];
    const root = field.split(".")[0];
    if (!known || known.includes(root)) return [];
    const close = nearMiss(root, known);
    return [`${at}: "${field}" isn't a field${close === undefined ? `; the rows have ${listed(known)}` : ` (did you mean ${close}?)`}`];
  });
  const shown = [p.group, "count", ...set.map((c) => c.name), ...(p.compare ? COMPARED : [])];
  for (const key of ["columns", "y"] as const) {
    for (const name of [p[key] ?? []].flat()) {
      if (!shown.includes(name)) problems.push(`${key}: "${name}" isn't one of the columns agg makes${didYouMean(name, shown)}`);
    }
  }
  return problems;
}

/**
 * The fields a kind's or a saved list's rows hold, where its fields are known: those, `at`, each
 * formula's column, and what Gizmo keeps on a kind's rows. Undefined where they aren't known, or a
 * stage above picks or groups them into rows of another shape.
 */
function knownFields(p: Panel): string[] | undefined {
  const stages = [...(p.upstream ?? []), p];
  if (!p.schema || !(p.kind || isListName(p.source)) || stages.some((s) => s.pick !== undefined || (s !== p && s.group !== undefined))) return undefined;
  return [...new Set([
    ...Object.keys(p.schema), "at", ...stages.flatMap((s) => Object.keys(s.compute ?? {})), ...(p.kind ? [...ROW_FIELDS, "settled"] : []),
  ])];
}

/**
 * Labels and formats the fields give fill in for those the panel doesn't; a share reads as a
 * percent unless the panel gives a format. A column of an `agg` set, but a count, shows as its
 * field does; a compare panel's before and change as the column of each group they compare.
 */
function showFields(p: Panel): void {
  const info = Object.entries(p.fieldInfo ?? {});
  const labels = Object.fromEntries(info.flatMap(([f, i]) => (i.label === undefined ? [] : [[f, i.label]])));
  if (Object.keys(labels).length) p.labels = { ...labels, ...p.labels };
  if (p.agg === "share" && p.format === undefined) p.format = p.group ? { share: "0%" } : "0%";
  const formats = Object.fromEntries(info.flatMap(([f, i]) => (i.format === undefined ? [] : [[f, i.format]])));
  if (typeof p.format !== "string" && Object.keys(formats).length) p.format = { ...formats, ...p.format };
  for (const c of aggColumns(p) ?? []) if (c.field !== undefined && c.agg !== "count") formatAs(p, c.name, c.field);
  if (comparesGroups(p)) for (const c of COMPARED) formatAs(p, c, comparedColumn(p));
}

/** Gives the column `to` the format the panel gives `from`, unless it has one of its own. */
function formatAs(p: Panel, to: string, from: string): void {
  if (typeof p.format === "string" || !p.format || Object.hasOwn(p.format, to) || !Object.hasOwn(p.format, from)) return;
  p.format = { ...p.format, [to]: p.format[from] };
}

/**
 * Properties a save would write into a note (a new one, or the note an embed or lens sits in) that
 * would make it run: `row`'s keys and the fields a form keeps beside them, else a form's fields. A
 * row action without `row` saves whatever the row holds, so those keys are dropped when the note is
 * written instead.
 */
function definitionProblems(p: Panel, view: string): string[] {
  const kind = p.target?.kind;
  if (kind !== "folder" && kind !== "this") return [];
  const typed = p.row ? keptFields(p) : view === "form" ? Object.keys(formFields(p)) : [];
  const said = (keys: string[], what: string) => keys.flatMap((k) => {
    const why = definitionReason(k);
    return why ? [`${what} "${k}", ${why}`] : [];
  });
  return [...said(Object.keys(p.row ?? {}), "row can't set"), ...said(typed, kind === "this" ? "save: this can't change" : "save can't set")];
}

/** What a `row:` value reads of the time it is saved for, besides the row's own fields. */
const ROW_STAMPS = ["date", "time", "at"];


/**
 * What the formulas among `row`'s values can't use: bad syntax, a function or `prev`, and on a form
 * or a button, a field the row being saved won't have. A row action's row holds what its source gives.
 */
function rowFormulaProblems(p: Panel, view: string): string[] {
  if (!p.row) return [];
  const errors = rowFormulaErrors(p.row);
  if (errors.length || (view !== "form" && view !== "button")) return errors;
  const fields = view === "form" ? Object.keys({ ...p.schema, ...p.fields }) : [];
  const known = [...fields, ...ROW_STAMPS];
  return Object.entries(p.row).flatMap(([field, value]) => {
    const text = rowFormula(value);
    const read = text === undefined ? undefined : formulaReads(text);
    const name = read && read.fields !== "*" ? read.fields.find((f) => !known.includes(f)) : undefined;
    if (name === undefined) return [];
    if (view === "button") return [`row.${field}: "${name}" isn't a field here; a button's row has only ${listed(ROW_STAMPS)}`];
    const close = nearMiss(name, fields);
    return [`row.${field}: "${name}" isn't a field of the form${close === undefined ? `; it has ${listed(known)}` : ` (did you mean ${close}?)`}`];
  });
}

/**
 * The `row` values that can't be a number, for a number field of the kind or block the panel saves
 * to: text that isn't one, a time, a form field that holds a date, a tick or choices that aren't
 * numbers, or text around a placeholder. A formula, or a value only known when the row is saved,
 * is checked then.
 */
function rowTypeErrors(p: Panel): string[] {
  const types = p.targetFields;
  if (!p.row || !types) return [];
  const form = typedFields(p);
  const notNumber = (type: string | string[] | undefined) =>
    Array.isArray(type) ? !type.some((c) => toNumber(c) !== undefined) : type === "date" || type === "time" || type === "checkbox";
  return Object.entries(p.row).flatMap(([field, value]) => {
    if (types[field] !== "number" || typeof value !== "string" || rowFormula(value) !== undefined) return [];
    const names = namesInTemplate(value);
    const whole = /^\{([^{}]+)\}$/.exec(value)?.[1].trim();
    const cant = names.length === 0
      ? value.trim() !== "" && toNumber(value) === undefined
      : whole !== undefined
        ? ROW_STAMPS.includes(whole) || (Object.hasOwn(form, whole) && notNumber(form[whole]))
        : toNumber(value.replace(/\{[^{}]+\}/g, "0")) === undefined;
    if (!cant) return [];
    return [`row.${field}: ${field} is a number field, and "${value}" ${names.length ? "can't be" : "isn't"} a number`];
  });
}

/** A source that names a list in the data note or app note (not a URL, not `notes`). */
export function isListName(source: string | undefined): source is string {
  return !!source && sourceDef(source).id === "list";
}

/** The note an embed or a lens sits in, for `save: this`; a lens's `for` scope, which writing there needs permission for. */
export interface HostNote {
  scope?: string;
}

/** What `save: this` says in an app note opened on its own, which Obsidian would reformat if it were written. */
export const SAVE_THIS_HOSTED = 'save: this works in an embed or a lens, where "this" is the note it sits in';

/**
 * Reads an app from a note's frontmatter. Returns undefined when the note isn't an app. `host` is
 * given when the app sits in another note (an embed, a lens), where `save: this` writes that note.
 */
export function readSpec(
  fm: Record<string, unknown> | undefined,
  opts: { now?: Date; notes?: NoteReader; path?: string; host?: HostNote } = {},
): SpecResult | undefined {
  if (fm && isKind(fm)) return readKind(fm, opts);
  if (!fm || !isApp(fm)) return undefined;
  let description = fm.app === true ? "" : String(fm.app);
  const versionError = checkVersion(fm.spec);
  // Keys written for a newer version may mean something else, so nothing is drawn.
  if (versionError) return { errors: [versionError], empty: false };
  const errors: string[] = [];
  const inputErrors: string[] = [];
  const inputs = readInputs(fm.inputs, inputErrors).filter((d) => d.name !== THIS);
  if (isPlainObject(fm.inputs) && THIS in fm.inputs) inputErrors.push(`inputs: ${TAKEN}`);
  const inputNames = new Set(inputs.map((d) => d.name));
  const selects = appSelects(fm, inputNames, inputErrors);
  // Selections are names like inputs, known before any `$name` is read; so is the note the app is in.
  const names = new Set([...inputNames, ...selects, THIS]);
  const blocks = readBlocks(fm.data, errors, names);
  errors.push(...inputErrors);
  const start = startingValues(inputs, opts.now ?? new Date());
  const expander = new Expander(opts.notes, opts.path ?? "");
  const scope = expander.appScope(blocks, names, selects);
  const isSelection = (n: string) => selects.has(n) || expander.selections.has(n);
  // Names whose values only come at run time, from whoever types or picks them.
  const typed = (n: string) => isSelection(n) || inputs.some((d) => d.name === n && d.kind === "text");
  const late = (n: string) => n === THIS || typed(n);
  // What runs while the app is closed fills its inputs with their starting values; nobody types or picks there.
  const notLate = (key: string, n: string) => `${key} can't depend on $${typedName(n)}, which has no value until someone ${isSelection(n) ? "picks a row" : "types"}`;
  // The background works only for app notes; in an embed or a lens these keys would never run.
  const notHere = (key: string) => `${key} works in an app note, not in an embed or a lens`;
  /** A panel's keys checked with these values; a name only typed or picked at run time is tried with stand-ins. */
  const checkAt = (template: Record<string, unknown>, uses: string[], values: Record<string, unknown>, strict: boolean) => (uses.some(late)
    ? checkStandIns(template, values, late, strict)
    : checkFilled(template, resolveInputs(template, values) as Record<string, unknown>, strict));
  // A block that records is fetched while its app is closed, read exactly as a panel naming it reads
  // it, so what it may touch is asked for from the same keys that are sent.
  const recorded: Record<string, PanelSpec> = {};
  const recordErrors: string[] = [];
  for (const [name, block] of blocks) {
    if (block.record === undefined) continue;
    const label = `data.${name}`;
    if (opts.host) {
      errors.push(`${label}: ${notHere("record")}`);
      continue;
    }
    const n = [...namesIn(block, names)].find(typed);
    if (n !== undefined) {
      errors.push(`${label}: ${notLate("record", n)}`);
      continue;
    }
    const before = expander.errors.length;
    const [p] = expander.expand({ view: "table", source: name }, scope, label);
    recordErrors.push(...expander.errors.splice(before));
    if (!p) continue;
    noteSecrets(p.template);
    const uses = refsIn(p.template);
    const r = checkAt(p.template, uses, start, true);
    recordErrors.push(...r.errors.map((e) => `${label}: ${e}`));
    const control = r.panel && controlKey(r.panel, opts.path ?? "");
    if (control) recordErrors.push(`${label}: "${control}" ${CONTROL_PROBLEM}`);
    else if (r.panel) recorded[name] = { template: p.template, panel: r.panel, label, inputs: uses, strict: true, writtenIn: p.writtenIn };
  }
  const shortcuts = new Set<string>();

  const panels: PanelSpec[] = [];
  const used = new Set<string>();
  /** Each selection's selecting panel, by label. */
  const selectedBy = new Map<string, string>();
  let count = 0;
  const check = (p: Produced, strict: boolean) => {
    const at = (e: string) => (p.label ? `${p.label}: ${e}` : e);
    const uses = refsIn(p.template);
    for (const n of uses) used.add(n);
    const bare = bareRefs(p.template).filter((n) => n === THIS || isSelection(n));
    if (bare.length) {
      errors.push(...[...new Set(bare)].map((n) => at(n === THIS ? "say which property: $this.rating" : `say which field: $${typedName(n)}.id`)));
      return;
    }
    if (p.template.save === THIS) {
      if (!opts.host) {
        errors.push(at(SAVE_THIS_HOSTED));
        return;
      }
      p.template.target = { kind: "this", ...(opts.host.scope ? { scope: opts.host.scope } : {}) };
    }
    // A board's moves write its group field, which, like `edit`, must be settled from the keys.
    const grouping = p.template.view === "board" ? refsIn(p.template.group)[0] : undefined;
    if (grouping !== undefined) {
      errors.push(at(`$${typedName(grouping)} can't be used in "group" on a board, where moving a card changes it`));
      return;
    }
    const selected = selectOf(p.template);
    if (selected !== undefined && isSelection(selected)) {
      if (selectedBy.has(selected)) {
        errors.push(at(`two panels select "${typedName(selected)}"`));
        return;
      }
      selectedBy.set(selected, p.label);
    }
    noteSecrets(p.template);
    const checkWith = (values: Record<string, unknown>) => checkAt(p.template, uses, values, strict);
    const r = checkWith(start);
    errors.push(...r.errors.map((e) => at(withViews(e))));
    // Any choice can be picked, so each must make a valid panel too.
    for (const def of inputs) {
      if (def.kind !== "choice" || !uses.includes(def.name)) continue;
      for (const option of def.options.slice(1)) {
        const other = checkWith({ ...start, [def.name]: option }).errors.filter((e) => !r.errors.includes(e));
        if (other.length === 0) continue;
        errors.push(...other.map((e) => at(`${e} (when $${def.name} is ${option})`)));
        break;
      }
    }
    if (r.panel?.alias !== undefined) {
      // Nothing in an embed or a lens runs a shortcut, so an alias there (often a kit's) is left out, not an error.
      if (opts.host) delete r.panel.alias;
      // An alias is typed to run a shortcut, so it makes one from its words when there is none.
      else if (r.panel.shortcut === undefined) {
        const id = aliasShortcut(r.panel.alias);
        if (id) r.panel.shortcut = id;
        else errors.push(at(`alias “${r.panel.alias}” makes no shortcut (it has no letters a-z or digits); add shortcut: too`));
      }
    }
    for (const key of ["shortcut", "pin", "alert", "then"] as const) {
      if (r.panel?.[key] === undefined) continue;
      // `$this` is the app's own note, which is there while the app is closed too.
      const n = uses.find(typed);
      if (opts.host) errors.push(at(notHere(key)));
      // A form's `then` runs with what was typed in it, which it reads like its other actions do.
      else if (n !== undefined && key !== "then") errors.push(at(notLate(key, n)));
    }
    // Where it can't run, it isn't asked for either; the rest of the panel still works.
    if (opts.host && r.panel?.then) delete r.panel.then;
    const shortcut = r.panel?.shortcut;
    if (shortcut !== undefined && shortcuts.has(shortcut)) errors.push(at(`two panels use the shortcut "${shortcut}"`));
    if (shortcut !== undefined) shortcuts.add(shortcut);
    // A permission is one line of the prompt; a line break in the key that asks for it would make it read as several.
    const control = r.panel && controlKey(r.panel, opts.path ?? "");
    if (control) {
      errors.push(at(`"${control}" ${CONTROL_PROBLEM}`));
      return;
    }
    if (r.panel) panels.push({ template: p.template, panel: r.panel, label: p.label, inputs: uses, strict, writtenIn: p.writtenIn });
  };
  // Each entry expands to one or more panels, checked in turn so each panel's problems stay together.
  const entry = (raw: Record<string, unknown>, label: string, strict: boolean) => {
    const before = expander.errors.length;
    const produced = expander.expand(raw, scope, label);
    errors.push(...expander.errors.slice(before));
    for (const p of produced) {
      if (++count === MAX_PANELS + 1) errors.push(`this app has more than ${MAX_PANELS} panels; only the first ${MAX_PANELS} are drawn`);
      if (count > MAX_PANELS) return;
      check(p, strict);
    }
  };
  /** A note that is one panel, its keys at the top. */
  let onePanel = false;
  if (fm.use !== undefined) {
    if (fm.panels !== undefined || fm.tabs !== undefined) errors.push("put - use: … inside panels to mix a component with other panels");
    else entry({ use: fm.use, with: fm.with }, "", true);
    if (!description) description = expander.describe(fm.use);
  } else if (Array.isArray(fm.panels) || (fm.tabs !== undefined && fm.tabs !== null)) {
    const before = errors.length;
    const entries = panelEntries(fm, errors);
    if (entries.length === 0 && errors.length === before) return { errors, empty: true };
    for (const { raw, label } of entries) {
      if (isPlainObject(raw)) entry(raw, label, true);
      else errors.push(`${label}: must be a set of keys`);
    }
  } else if (fm.view !== undefined) {
    onePanel = true;
    // The note's other properties aren't part of the panel, nor is the app's own layout.
    entry(Object.fromEntries(Object.entries(fm).filter(([k]) => k in KEY_TYPES && !(k === "layout" && isLayout(fm.layout)))), "", false);
  } else {
    return { errors, empty: true };
  }
  errors.push(...expander.shownErrors(scope));
  errors.push(...fieldTypos(panels, blocks, fm.store !== undefined && fm.store !== null));
  // A recorded block's problem is told once, under the panel that already shows it if there is one.
  errors.push(...recordErrors.filter((e) => !errors.some((x) => x.endsWith(e.slice(e.indexOf(": "))))));
  for (const d of inputs) if (!used.has(d.name)) errors.push(`input "${d.name}" isn't used by any panel`);
  const selections = [...selects, ...expander.selections];
  for (const n of selections) {
    if (used.has(n)) continue;
    const label = selectedBy.get(n);
    errors.push(`${label ? `${label}: ` : ""}selection "${typedName(n)}" isn't used by any panel`);
  }

  let refreshMs: number | undefined;
  if (fm.refresh !== undefined) {
    refreshMs = parseDuration(fm.refresh);
    if (!refreshMs) errors.push(`refresh must look like 30s, 5m, 1h`);
    else if (refreshMs < 10_000) refreshMs = 10_000;
  }
  let store: string | undefined;
  if (fm.store !== undefined && fm.store !== null) {
    if (typeof fm.store === "string" && hasControl(fm.store)) errors.push(`store ${CONTROL_PROBLEM}`);
    else if (typeof fm.store === "string" && fm.store.trim()) store = fm.store;
    else errors.push(`store must be a note, e.g. store: "[[Weight log]]"`);
  }
  // Data is written into the store's properties; an app's or component's own keys are no place for it.
  const stored = store === undefined ? undefined : opts.notes?.resolve(storeTarget(store), opts.path ?? "");
  const storedFm = stored === undefined ? undefined : opts.notes!.frontmatter(stored);
  // A kind's data note holds the kind's rows, which apps read and save by linking to the kind.
  const kindNote = stored !== undefined && / data\.md$/i.test(stored) ? stored.replace(/ data\.md$/i, ".md") : undefined;
  if (runsAsApp(storedFm)) {
    errors.push(isKind(storedFm)
      ? `store can't be a kind note; read its rows with source: "[[${basename(stored!)}]]"`
      : `store can't be an app or a component note; name a note that only holds data, e.g. store: "[[Weight log]]"`);
    store = undefined;
  } else if (kindNote !== undefined && isKind(opts.notes!.frontmatter(kindNote))) {
    errors.push(`store can't be ${basename(stored!)}, which holds the rows of ${basename(kindNote)}; read them with source: "[[${basename(kindNote)}]]"`);
    store = undefined;
  } else if (store !== undefined && isPolicyPath(stored ?? notePath(storeTarget(store)))) {
    errors.push(`store can't be ${basename(POLICY_PATH)}, your data policy; name a note that only holds data`);
    store = undefined;
  }
  // Only text is the setting: a list or table called devices, from before the key existed, stays data.
  let split: boolean | undefined;
  if (typeof fm.devices === "string") {
    if (fm.devices === "split") split = true;
    else errors.push("devices must be split, e.g. devices: split");
  }
  // Only text is the setting, as with devices; in a note that is one panel, any other layout is that
  // panel's own (a table's cards, a calendar's year).
  let layout: AppSpec["layout"] = "composed";
  if (isLayout(fm.layout)) layout = fm.layout;
  else if (typeof fm.layout === "string" && !onePanel) errors.push("layout must be composed or grid, e.g. layout: grid");
  // Only a list is the setting: an app that saves a field called expect into its own note keeps it as data.
  const expect = areRules(fm.expect) ? readExpect(fm.expect, errors) : [];
  const expected: Record<string, PanelSpec> = {};
  for (const rule of expect) {
    if (rule.kind === "value") continue;
    const label = `expect.${rule.id}`;
    if (opts.host) {
      errors.push(`${label}: ${notHere("expect")}`);
      continue;
    }
    // A state rule is an alert on the rows of its source, as a count; a rhythm's rows are read at its
    // deadlines, and its then (checked as an alert's is) is kept beside them for what it asks and sends.
    const raw = rule.kind === "state"
      ? { view: "number", title: rule.say ?? rule.id, source: rule.source, agg: "count", alert: rule.none, ...(rule.then && { then: rule.then }) }
      : { view: "table", title: rule.say ?? rule.id, source: rule.source };
    let then: Then | undefined;
    if (rule.kind === "rhythm" && rule.then) {
      const c = checkPanel({ view: "number", source: rule.source, alert: "> 0", then: rule.then }, true);
      const wrong = c.errors.filter((e) => e.includes("then"));
      errors.push(...wrong.map((e) => `${label}: ${e}`));
      then = wrong.length ? undefined : c.panel?.then;
    }
    const before = expander.errors.length;
    const [p] = expander.expand(raw, scope, label);
    errors.push(...expander.errors.splice(before));
    if (!p) continue;
    const uses = refsIn(p.template);
    const r = checkAt(p.template, uses, start, true);
    errors.push(...r.errors.map((e) => `${label}: ${e}`));
    if (r.panel) expected[rule.id] = { template: p.template, panel: { ...r.panel, ...(then && { then }) }, label, inputs: uses, strict: true, writtenIn: p.writtenIn };
  }
  const spec = {
    description, layout, panels, refreshMs, store, split, inputs, selections,
    blocks: Object.fromEntries(blocks), recorded, expect, expected, read: expander.read, links: [...expander.links],
  };
  return { spec, errors, empty: false };
}

/**
 * Reads a kind note as the app that shows it: a line to add a row and the rows themselves, kept in
 * the kind's own data note, where every app that links to the kind reads and saves them.
 */
function readKind(fm: Record<string, unknown>, opts: Parameters<typeof readSpec>[1]): SpecResult {
  const name = kindName(fm)!;
  const problem = kindProblem(name) ?? fieldsProblem(fm.fields as Record<string, unknown>);
  if (problem) return { errors: [problem], empty: false };
  if (opts?.host) return { errors: ["a kind shows in its own note, not in an embed or a lens"], empty: false };
  const word = typeof fm.shortcut === "string" || typeof fm.shortcut === "number" ? whatIfProblem("shortcut", String(fm.shortcut)) : undefined;
  // Told as the kind's own key; its line still shows, without the word.
  const read = readSpec(kindApp(word ? { ...fm, shortcut: undefined } : fm, name), opts)!;
  if (!read.spec) return read;
  const fields = readFields(fm.fields as Record<string, unknown>).types;
  const match = readMatch(fm.match, fields);
  const imports = readImports(fm.import, fields);
  const share = readShare(fm.share);
  const seal = readSeal(fm.seal);
  const path = opts?.path ?? "";
  // Its own form adds to the kind's rows as a form of any app that saves to the kind does.
  for (const ps of read.spec.panels) {
    const t = ps.panel.target;
    if (t?.kind !== "list" || t.name !== name) continue;
    ps.panel.target = { ...t, at: path };
    ps.template.target = ps.panel.target;
  }
  return {
    ...read,
    spec: { ...read.spec, kind: { path, name, fields, match: match.rule, imports: imports.maps, ...(share.share && { share: share.share }), ...(seal.seal && { seal: seal.seal }) } },
    errors: [...(word ? [word] : []), ...read.errors, ...match.errors, ...imports.errors, ...share.errors, ...seal.errors],
  };
}

function isLayout(v: unknown): v is AppSpec["layout"] {
  return v === "composed" || v === "grid";
}

/** Keys whose values name fields of the rows a panel reads. */
export const FIELD_KEYS = ["field", "x", "y", "group", "sort", "columns", "edit"] as const;

/** The fields saving a row from a panel writes besides `at`; undefined when it saves the whole row it sits on. */
function writtenBy(p: Panel): string[] | undefined {
  if (p.view === "timer" && p.minutes === undefined) return [...new Set([...Object.keys(p.row ?? {}), ...elapsedFields(p)])];
  if (p.row) return Object.keys(p.row);
  if (p.view === "form") return Object.keys(p.fields ?? {});
  if (p.view === "button") return [];
  if (p.view === "timer") return ["minutes"];
  return undefined;
}

/**
 * The fields each saved list's rows hold, as the app's own panels write them: `at`, each writer's
 * `row` keys or form fields, and the fields of the block it saves to, whose defaults are saved too.
 * `whole` holds the lists whose rows no key describes: those a row action saves whole rows to, a
 * checklist ticks or a recorded block fills. With `shared`, other apps may write the same store, so
 * no list's fields are known from this app's panels alone. `self` is the kind note being read, whose
 * own form describes its rows.
 */
export function savedFields(panels: readonly PanelSpec[], blocks: Blocks, shared: boolean, self?: string): { written: Map<string, Set<string>>; whole: Set<string> } {
  const written = new Map<string, Set<string>>();
  const whole = new Set([...blocks].flatMap(([name, b]) => (b.record === undefined ? [] : [typeof b.into === "string" ? b.into : `${name}_log`])));
  for (const { panel: p } of panels) {
    if (p.view === "checklist" && p.save) whole.add(p.save);
    // A kind's rows are described by the kind's own fields, not by what this app saves into them.
    if (p.target?.kind !== "list" || (p.target.at !== undefined && p.target.at !== self)) continue;
    const fields = writtenBy(p);
    if (!fields) whole.add(p.target.name);
    else if (!shared) written.set(p.target.name, new Set([...(written.get(p.target.name) ?? []), "at", ...fields, ...Object.keys(p.schema ?? {})]));
  }
  return { written, whole };
}

/**
 * Field names one typo away from a field the panel's rows are known to hold, as errors that still
 * let the panel show. Only a saved list's rows are known: from its block's fields, or from what the
 * app's panels save into it. Web, notes, tasks and file rows hold fields no key declares, so their
 * panels are never checked.
 */
function fieldTypos(panels: readonly PanelSpec[], blocks: Blocks, shared: boolean): string[] {
  const { written, whole } = savedFields(panels, blocks, shared);
  return panels.flatMap((ps) => {
    const p = ps.panel;
    const stages = [...(p.upstream ?? []), p];
    if (!isListName(p.source) || whole.has(p.source) || stages.some((s) => s.pick !== undefined)) return [];
    if (!p.schema && !written.has(p.source)) return [];
    const declared = new Set([
      ...Object.keys(p.schema ?? {}), ...(written.get(p.source) ?? []), "at",
      ...stages.flatMap((s) => Object.keys(s.compute ?? {})), ...(stages.some((s) => s.group) ? ["count", "share"] : []),
    ]);
    const at = (e: string) => (ps.label ? `${ps.label}: ${e}` : e);
    return FIELD_KEYS.flatMap((key) => {
      // A field an input names is only known once it is picked.
      if (refsIn(ps.template[key]).length) return [];
      const value = p[key];
      return (Array.isArray(value) ? value : value === undefined ? [] : [value]).flatMap((typed) => {
        const down = key === "sort" && typed.startsWith("-");
        const name = down ? typed.slice(1) : typed;
        const close = declared.has(name) ? undefined : nearMiss(name, declared);
        return close === undefined ? [] : [at(`${key}: "${name}" isn't a field (did you mean ${down ? "-" : ""}${close}?)`)];
      });
    });
  });
}

/** The names an app's own panel entries select (beside `use` too), checked. */
function appSelects(fm: Record<string, unknown>, inputs: ReadonlySet<string>, errors: string[]): Set<string> {
  // A tabs problem is told once, where the panels are read.
  const listed = Array.isArray(fm.panels) || (fm.tabs !== undefined && fm.tabs !== null);
  const entries = fm.use !== undefined ? [] : listed ? panelEntries(fm, []) : fm.view !== undefined ? [{ raw: fm, label: "" }] : [];
  const out = new Set<string>();
  entries.forEach(({ raw: entry, label }) => {
    const name = selectOf(entry);
    if (name === undefined || out.has(name)) return;
    const at = label ? `${label}: ` : "";
    if (!NAME.test(name)) errors.push(`${at}select: "${name}" can only use letters, digits and _`);
    else if (name === THIS) errors.push(`${at}select: ${TAKEN}`);
    else if (inputs.has(name)) errors.push(`${at}select: "${name}" is already an input`);
    else out.add(name);
  });
  return out;
}

/** Names read whole (`$quake`, no path) in a template; a formula's values are bound whole by design. */
function bareRefs(value: unknown, out: string[] = []): string[] {
  if (value instanceof InputRef) {
    if (!value.path) out.push(value.input);
  } else if (value instanceof InputText) {
    for (const p of value.parts) bareRefs(p, out);
  } else if (Array.isArray(value)) {
    for (const v of value) bareRefs(v, out);
  } else if (isPlainObject(value) && !(value instanceof Date)) {
    for (const [k, v] of Object.entries(value)) if (k !== "vars" && k !== "rowVars") bareRefs(v, out);
  }
  return out;
}

/**
 * What a name whose value only comes at run time stands for while checking: each of these is
 * tried in turn, and only problems every one of them has are reported, since the others depend on
 * what will be typed or picked.
 */
const STAND_INS: readonly unknown[] = ["x", 1, true];

/** Checks a template with each stand-in for the `late` names; the panel is the first that checks out. */
function checkStandIns(
  template: Record<string, unknown>, values: Readonly<Record<string, unknown>>, late: (name: string) => boolean, strict: boolean,
): { panel?: Panel; errors: string[] } {
  const runOne = (s: unknown) => {
    const filled = resolveWith(template, (ref) => (late(ref.input) ? s : readRef(values[ref.input], ref.path)), []);
    return checkTemplate(filled as Record<string, unknown>, strict);
  };
  const r0 = runOne(STAND_INS[0]);
  let found = r0.panel;
  let common = r0.errors;
  // When the first stand-in already produces a valid panel with zero errors, the remaining stand-ins cannot change the result.
  if (!found || common.length > 0) {
    for (let i = 1; i < STAND_INS.length; i++) {
      const r = runOne(STAND_INS[i]);
      if (!found && r.panel) found = r.panel;
      if (common.length > 0) common = common.filter((e) => r.errors.includes(e));
      if (found && common.length === 0) break;
    }
  }
  if (!found) return r0;
  // A stand-in is no value anyone gave: where a title shows the checked panel, it says … in its place.
  const title = template.title !== undefined && typeof found.title === "string"
    ? String(resolveWith(template.title, (ref) => (late(ref.input) ? "…" : readRef(values[ref.input], ref.path)), []))
    : undefined;
  const panel = title === undefined ? found : { ...found, title };
  return { panel, errors: common };
}

/** What opening a component note shows: how to use it, and a preview when every param has a default. */
export interface ComponentPreview {
  result: SpecResult;
  usage: string;
  /** Params without a default; the preview needs them all filled. */
  missing: string[];
  /** A lens's `for` scope: it runs on the notes there, so it isn't previewed on its own. */
  lens?: string;
}

/**
 * Reads a component note as an app that uses it. Params without a default are filled with their
 * own names, so its keys can still be checked; only a component whose params all have defaults
 * is drawn.
 */
export function readComponentPreview(fm: Record<string, unknown>, opts: { now?: Date; notes?: NoteReader; path: string }): ComponentPreview {
  const params = componentParams(fm.params) ?? new Map<string, unknown>();
  const missing = [...params].filter(([, v]) => v === undefined).map(([k]) => k);
  const self = opts.path.replace(/\.md$/i, "");
  const lens = fm.for === undefined || fm.for === null ? undefined : readFor(fm.for);
  const scope = lens && "scope" in lens ? lens.scope : undefined;
  // A lens is checked as it runs: sitting in a note of its scope, each param read from the note's
  // property of that name, so what it asks for (a property it sends, say) is what it will ask.
  const result = readSpec({
    app: fm.component === true ? "" : String(fm.component),
    use: `[[${self}]]`,
    with: Object.fromEntries(scope ? [...params.keys()].map((n) => [n, `$this.${n}`]) : missing.map((n) => [n, n])),
  }, scope ? { ...opts, host: { scope } } : opts)!;
  const values = [...params].map(([k, v]) => `${k}: ${v === undefined ? "…" : typeof v === "string" ? v : JSON.stringify(v)}`);
  const usage = `panels:\n  - use: "[[${basename(opts.path)}]]"${values.length ? `\n    with: {${values.join(", ")}}` : ""}`;
  return { result, usage, missing, lens: scope };
}

/**
 * The panels whose title or label (as typed) is one of `names`, for an embed that shows part of an
 * app, with the inputs those panels use. `app` names the app in messages.
 */
export function pickPanels(spec: AppSpec, names: readonly string[], app: string): { spec: AppSpec; errors: string[] } {
  const namesOf = (ps: PanelSpec) => [ps.template.title, ps.template.label].filter((v): v is string => typeof v === "string");
  const panels = spec.panels.filter((ps) => namesOf(ps).some((n) => names.includes(n)));
  const known = spec.panels.map((ps) => namesOf(ps)[0]).filter((n) => n !== undefined);
  const has = known.length ? `it has ${known.join(", ")}` : "none of its panels has a title or label";
  const errors = names.filter((n) => !spec.panels.some((ps) => namesOf(ps).includes(n)))
    .map((n) => `panels: ${app} has no panel called "${n}" (${has})`);
  const inputs = spec.inputs.filter((d) => panels.some((ps) => ps.inputs.includes(d.name)));
  return { spec: { ...spec, panels, inputs }, errors };
}

/** Notes on a template the secrets typed in it, when there are any. */
function noteSecrets(template: Record<string, unknown>): void {
  const secrets = typedSecrets(template);
  if (secrets.length) template.secrets = secrets;
}

/**
 * The secrets typed whole in a template's source, headers and body, before any `$name` is filled:
 * the only ones its requests may fill. Text beside a `$name` is read piece by piece, so a value
 * can't complete a placeholder the note only started.
 */
function typedSecrets(template: Record<string, unknown>): string[] {
  const out = new Set<string>();
  const walk = (v: unknown) => {
    if (typeof v === "string") for (const id of secretIds(v)) out.add(id);
    else if (v instanceof InputText) v.parts.forEach(walk);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (isPlainObject(v) && !(v instanceof InputRef) && !(v instanceof Date)) Object.values(v).forEach(walk);
  };
  walk(template.source);
  for (const v of Object.values(isPlainObject(template.headers) ? template.headers : {})) walk(v);
  walk(template.body);
  return [...out].sort();
}
