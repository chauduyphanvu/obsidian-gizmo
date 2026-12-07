/**
 * An app's settings: the values its keys read from its own note, each to change in place of typing
 * YAML, saved together as one change with Undo. They are the properties it reads as
 * `$this.<name>`, and for an app note that is one kit, the values its `with:` gives the kit.
 */
import { componentParams, linkOf, panelEntries, type NoteReader } from "./expand.ts";
import { isPlainObject } from "./keys.ts";
import { parsedBlock, propertiesUsed, refsByKey } from "./pull.ts";
import type { AppSpec } from "./spec.ts";
import { fillParams } from "./template.ts";

/** A value an app's keys read from its own note: one of its properties, or an entry of the `with:` of the kit it is. */
export interface NoteValue {
  name: string;
  in: "property" | "with";
  /** What the note holds now; undefined when it lacks it. */
  value: string | number | boolean | undefined;
  /** Where the app uses it: "the max of Against my limit". */
  uses: string[];
}

/** What Save writes: properties of the app's note, and entries of its `with:`. */
export interface SettingsChanges {
  properties: Record<string, unknown>;
  with: Record<string, unknown>;
}

type Scalar = string | number | boolean;
const scalar = (v: unknown): v is Scalar => typeof v === "string" || typeof v === "number" || typeof v === "boolean";
const NUMBER = /^-?\d+(\.\d+)?$/;

/**
 * Each value an app's keys read from its own note, in the order first read, with what the note
 * holds now: each property read as `$this.<name>`, then for an app note that is one kit, each param
 * of the kit. A value holding a list or a set of keys isn't one field, and is left out.
 */
export function noteSettings(spec: AppSpec, fm: Record<string, unknown>, notes: NoteReader, path: string): NoteValue[] {
  const out: NoteValue[] = [];
  for (const [name, uses] of propertiesUsed(spec)) {
    const value = fm[name] ?? undefined;
    if (value === undefined || scalar(value)) out.push({ name, in: "property", value, uses });
  }
  return [...out, ...kitValues(spec, fm, notes, path)];
}

/**
 * For an app note that is one kit (`use:` and `with:` at its top), each param the kit takes, with
 * the value `with:` gives it, else the kit's default, and where the kit uses it. A param given a
 * value read when the app runs (`$this.goal`) is that property, listed as one.
 */
function kitValues(spec: AppSpec, fm: Record<string, unknown>, notes: NoteReader, path: string): NoteValue[] {
  const link = linkOf(fm.use);
  const kitPath = link === undefined ? undefined : notes.resolve(link, path);
  const kit = kitPath === undefined ? undefined : spec.read[kitPath];
  const params = isPlainObject(kit) ? componentParams(kit.params) : undefined;
  if (!isPlainObject(kit) || !params) return [];
  const given = isPlainObject(fm.with) ? fm.with : {};
  const values = new Map([...params].map(([name, fallback]) => [name, Object.hasOwn(given, name) ? given[name] : fallback]));
  const uses = kitUses(kit, values);
  return [...values].flatMap(([name, v]) => {
    const value = v ?? undefined;
    if ((value !== undefined && !scalar(value)) || (typeof value === "string" && /\$[A-Za-z_]/.test(value))) return [];
    return [{ name, in: "with" as const, value, uses: uses.get(name) ?? [] }];
  });
}

/** Where a kit uses each of its params: in its panels' keys, each panel by its title as this app fills it in, then in its data blocks. */
function kitUses(kit: Record<string, unknown>, values: ReadonlyMap<string, unknown>): Map<string, string[]> {
  const names = new Set(values.keys());
  const out = new Map<string, string[]>();
  const add = (keys: Record<string, unknown>, of: string) => {
    for (const [key, ref] of refsByKey(parsedBlock(keys, names))) {
      if (!names.has(ref.input)) continue;
      const use = `the ${key} of ${of}`;
      const list = out.get(ref.input);
      if (!list) out.set(ref.input, [use]);
      else if (!list.includes(use)) list.push(use);
    }
  };
  for (const { raw, label } of panelEntries(kit, [])) {
    if (!isPlainObject(raw)) continue;
    const title = fillParams(raw.title, values, []);
    add(raw, typeof title === "string" ? title : label);
  }
  for (const [name, block] of Object.entries(isPlainObject(kit.data) ? kit.data : {})) if (isPlainObject(block)) add(block, name);
  return out;
}

/** What a value's field is known by: a property and a `with:` param may share a name. */
export const settingKey = (v: Pick<NoteValue, "in" | "name">) => `${v.in}:${v.name}`;

/**
 * What Save writes, from what each field holds, by its settingKey: only the values changed, each
 * typed as the value it replaces. A field left empty, or a number field that doesn't hold a number,
 * keeps what it was; a value the note lacked is a number when it reads as one, as YAML reads it
 * typed in the note.
 */
export function settingsChanges(values: readonly NoteValue[], typed: Readonly<Record<string, string | boolean>>): SettingsChanges {
  const out: SettingsChanges = { properties: {}, with: {} };
  for (const v of values) {
    const t = typed[settingKey(v)];
    if (t === undefined) continue;
    let next: Scalar;
    if (typeof t === "boolean") next = t;
    else {
      const text = t.trim();
      if (text === "") continue;
      const number = typeof v.value === "number" || (v.value === undefined && NUMBER.test(text));
      next = number ? Number(text) : text;
      if (number && !Number.isFinite(next)) continue;
    }
    if (next !== v.value) (v.in === "with" ? out.with : out.properties)[v.name] = next;
  }
  return out;
}
