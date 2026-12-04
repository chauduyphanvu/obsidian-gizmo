import type { Panel } from "./spec.ts";

type Fields = NonNullable<Panel["fields"]>;

/** A form's fields: its own, else those of the block it saves to; none when it has neither. */
export function formFields(p: Pick<Panel, "fields" | "schema">): Fields {
  return p.fields ?? p.schema ?? {};
}

/** The fields a panel's run takes from what is typed: a form's; a button or a checklist has none. */
export function typedFields(p: Pick<Panel, "view" | "fields" | "schema">): Fields {
  return p.view === "form" ? formFields(p) : {};
}

/**
 * The fields a form keeps as typed beside its `row`: those it shows that are fields of the kind or
 * block it saves to and that `row` doesn't name. None without `row` (the form's values are the row)
 * or where the target declares no fields (`row` is the whole row).
 */
export function keptFields(p: Pick<Panel, "view" | "fields" | "schema" | "row" | "targetFields">): string[] {
  const { row, targetFields } = p;
  if (!row || !targetFields) return [];
  return Object.keys(typedFields(p)).filter((f) => Object.hasOwn(targetFields, f) && !Object.hasOwn(row, f));
}

/** Whether a view shows one figure: a number or a progress panel, whose value a shortcut answers with and an alert reads. */
export function isFigure(p: { view: string }): boolean {
  return p.view === "number" || p.view === "progress";
}

/** The list a checklist ticks into: its `save`, else `checked`. */
export function checklistList(p: Pick<Panel, "save">): string {
  return p.save ?? "checked";
}
