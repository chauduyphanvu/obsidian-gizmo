import { textOf } from "../text.ts";
import { compilePath, formatValue, rowsOf, toNumber, type Row } from "../data.ts";
import { display, formatErrors, formatFor, labelFor, labelOf, mapped } from "../format.ts";
import { NONE } from "../group.ts";
import type { Panel } from "../spec.ts";
import { legendItem, svg } from "./chart.ts";
import { ANY_ARROW, describeChart, emptyText, groupedTotals, heading, redraw, roving, selectable, seriesNames, whyEmpty } from "./common.ts";
import { DATA_KEYS, GROUP_KEYS } from "../keys.ts";
import type { ViewDef } from "./registry.ts";

/** Most slices drawn; past this the smallest fold into "Other". */
export const MAX_SLICES = 6;
const SIZE = 168, RING = 26;

export interface Slice { name: string; value: number; colour: string }

/** Slices largest first, values of zero or less dropped, the smallest folded into "Other". */
export function slicesOf(rows: unknown[], nameField: string, valueField: string): Slice[] {
  const getName = compilePath(nameField);
  const getVal = compilePath(valueField);
  const raw: { name: string; value: number }[] = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const value = toNumber(getVal(r)) ?? 0;
    if (value > 0) raw.push({ name: textOf(getName(r) ?? NONE), value });
  }
  raw.sort((a, b) => b.value - a.value);
  const shown = raw.length > MAX_SLICES ? raw.slice(0, MAX_SLICES - 1) : raw;
  // Colours follow the names, not the sizes, so a slice keeps its colour as values change.
  const names = shown.map((s) => s.name).sort((a, b) => a.localeCompare(b));
  const slices = shown.map((s) => ({ ...s, colour: `gz-s${names.indexOf(s.name) + 1}` }));
  if (raw.length > shown.length) {
    let restSum = 0;
    for (let i = shown.length; i < raw.length; i++) restSum += raw[i].value;
    slices.push({ name: "Other", value: restSum, colour: "gz-other" });
  }
  return slices;
}

function arc(a0: number, a1: number): string {
  const c = SIZE / 2, R = c - 2, r = R - RING;
  const at = (rad: number, a: number) => `${(c + rad * Math.cos(a)).toFixed(2)},${(c + rad * Math.sin(a)).toFixed(2)}`;
  const large = a1 - a0 > Math.PI ? 1 : 0;
  return `M${at(R, a0)}A${R},${R} 0 ${large} 1 ${at(R, a1)}L${at(r, a1)}A${r},${r} 0 ${large} 0 ${at(r, a0)}Z`;
}

export const pie: ViewDef = {
  id: "pie",
  keys: [...DATA_KEYS, ...GROUP_KEYS, "x", "y", "agg", "of", "label", "unit", "decimals", "format", "labels", "values", "select", "detail", "alert", "empty"],
  span: 2,
  needsSource: true,
  validate(p: Panel) {
    const ys = seriesNames(p);
    const one = ys.length > 1 ? ["pie takes one y"] : [];
    const format = formatErrors(p);
    if (p.group) return [...(p.x ? ["leave out x: the slices are the groups"] : []), ...groupedTotals(p, ys, "y"), ...one, ...format];
    return [...(p.x && ys.length ? [] : ["pie needs x (slice names) and y (sizes), or group"]), ...groupedTotals(p, [], "y"), ...one, ...format];
  },
  examples: [
    { panel: { view: "pie", source: "notes", from: "Books", group: "genre" } },
    { panel: { view: "pie", source: "spending", group: "category", y: "amount", agg: "sum", unit: "$" } },
    { panel: { view: "pie", source: "budget", x: "category", y: "amount" } },
    { panel: { view: "pie", source: "spending", group: "category", y: "amount", agg: "sum", format: "$0,0.00" } },
    { panel: { view: "pie", source: "spending", group: "category", y: "amount", agg: "sum", format: "dollars" }, errors: ['format "dollars" isn\'t a number pattern or one of date, time, datetime, relative, until, duration, bytes'] },
    { panel: { view: "pie", source: "spending", group: "category", y: "amount", agg: "sum", labels: { amount: "Spent" }, values: { category: { eat: "Food" } } } },
    { panel: { view: "pie", source: "spending", group: "category", labels: "Spent" }, errors: ['"labels" has the wrong type (expected a set of name: text)'] },
    { panel: { view: "pie", source: "spending", group: "category", values: { category: "Food" } }, errors: ['"values" has the wrong type (expected a set of field: {value: text})'] },
    { panel: { view: "pie", source: "budget", x: "category" }, errors: ["pie needs x (slice names) and y (sizes), or group"] },
    { panel: { view: "pie", source: "s", group: "g", y: ["a", "b"], agg: "sum" }, errors: ["pie takes one y"] },
    { panel: { view: "pie", source: "spending", group: "category", y: "amount", agg: "sum", select: "category" } },
  ],
  mount: (el, p, ctx) => redraw(el, (data) => {
    heading(el, p, p.label);
    const rows = rowsOf(data);
    const nameField = p.group ?? p.x!;
    const sized = seriesNames(p)[0] ?? "count";
    const slices = slicesOf(rows, nameField, sized);
    if (slices.length === 0) {
      whyEmpty(el, p, ctx, el.createDiv({ cls: "gz-empty", text: rows.length ? "Nothing to show yet." : emptyText(p, ctx.now, "Nothing to show yet.") }));
      return;
    }
    const total = slices.reduce((sum, s) => sum + s.value, 0);
    const fmt = (v: number) => (formatFor(p, sized) !== undefined ? display(p, sized, v, ctx.now) : formatValue(v, p.decimals) + (p.unit ? ` ${p.unit}` : ""));
    const share = (v: number) => `${Math.round((v / total) * 100)}%`;
    const box = el.createDiv({ cls: "gz-pie" });
    const root = svg("svg", { viewBox: `0 0 ${SIZE} ${SIZE}`, class: "gz-pie-svg" }, box);
    const readout = el.createDiv({ cls: "gz-readout" });
    // The sized field's label, when the panel gives one, says what the total is of.
    const showTotal = () => readout.setText(`${labelFor(p, sized) ?? "Total"} · ${fmt(total)}`);
    const shapes = slices.length === 1
      ? [svg("circle", { cx: SIZE / 2, cy: SIZE / 2, r: SIZE / 2 - 2 - RING / 2, "stroke-width": RING, class: `gz-ring ${slices[0].colour}` }, root)]
      : (() => {
        let a = -Math.PI / 2;
        return slices.map((s) => {
          const a1 = a + (s.value / total) * Math.PI * 2;
          const path = svg("path", { d: arc(a, a1), class: `gz-slice ${s.colour}` }, root);
          a = a1;
          return path;
        });
      })();
    // Every slice's value and share is printed here too, so nothing depends on telling colours apart.
    // Its entries are also how the keyboard and screen readers pick a slice: one Tab stop, the arrows between them.
    const legend = box.createDiv({ cls: "gz-pie-legend" });
    roving(legend, ANY_ARROW);
    const names = slices.map((s) => (s.colour === "gz-other" ? s.name : mapped(p, nameField, s.name) ?? s.name));
    const getName = compilePath(nameField);
    const byName = new Map<string, Row>();
    for (let i = 0; i < rows.length; i++) {
      const k = textOf(getName(rows[i]) ?? NONE);
      if (!byName.has(k)) byName.set(k, rows[i]);
    }
    slices.forEach((s, i) => {
      const name = names[i];
      const item = legendItem(legend, s.colour, name);
      item.createSpan({ cls: "gz-pie-value", text: `${fmt(s.value)} · ${share(s.value)}` });
      shapes[i].addEventListener("pointerenter", () => readout.setText(`${name} · ${fmt(s.value)} · ${share(s.value)}`));
      shapes[i].addEventListener("pointerleave", showTotal);
      // "Other" folds several rows together, so there is no one row to pick.
      const row = s.colour === "gz-other" ? undefined : byName.get(s.name);
      if (row) {
        selectable(shapes[i], p, ctx, row, name, false, false);
        selectable(item, p, ctx, row, `${name}: ${fmt(s.value)}, ${share(s.value)}`);
      }
    });
    const title = p.title ?? p.label ?? `${labelOf(p, sized)} by ${labelOf(p, nameField)}`;
    describeChart(root, `${title}: ${slices.map((s, i) => `${names[i]} ${share(s.value)}`).join(", ")}; total ${fmt(total)}`);
    showTotal();
    if (p.label && p.title) el.createDiv({ cls: "gz-label", text: p.label });
  }),
};
