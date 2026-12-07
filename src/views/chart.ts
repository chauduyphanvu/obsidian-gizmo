import { listed, textOf } from "../text.ts";
import { compilePath, extent, formatValue, rowsOf, seriesOf, type Point, type Row } from "../data.ts";
import { dateWindow, periodStart, shiftPeriod, toTime, type Per } from "../time.ts";
import { formatErrors, formatFor, formatWith, labelFor, labelOf, localeDate, mapped } from "../format.ts";
import { NONE, OTHER, aggColumns, partColumn } from "../group.ts";
import { comparedColumn, groupedCompareErrors } from "../compare.ts";
import type { Panel } from "../spec.ts";
import { LEFT_RIGHT, describeChart, emptyText, groupedTotals, heading, picks, roving, selectable, seriesNames, whyEmpty } from "./common.ts";
import { DATA_KEYS, GROUP_KEYS } from "../keys.ts";
import type { PanelHandle, ViewDef } from "./registry.ts";

const NS = "http://www.w3.org/2000/svg";
/** The frame of a chart: height, and room left, right, top and bottom for the axes. Scatter shares it. */
export const H = 220, L = 52, R = 14, T = 14, B = 26;
/** The room a goal's label gets right of the plot, at least. */
const GUTTER = 64;
/** Most series one chart draws: past this, colours stop being told apart. */
export const MAX_SERIES = 6;
/** Bars are at most this wide, with a gap between neighbours and rounded data ends. */
const BAR_MAX = 46, GAP = 2, RADIUS = 4;
/** Most categories a chart's summary names one by one; past this it gives the highest and lowest. */
const NAMED = 6;

export function svg<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number>, parent: Element): SVGElementTagNameMap[K] {
  // In the parent's own document: a pop-out window has its own.
  const el = parent.ownerDocument.createElementNS(NS, tag);
  for (const k in attrs) el.setAttribute(k, String(attrs[k]));
  parent.appendChild(el);
  return el;
}

const FMT_MON_YR: Intl.DateTimeFormatOptions = { month: "short", year: "numeric" };
const FMT_MON_DAY: Intl.DateTimeFormatOptions = { month: "short", day: "numeric" };
const FMT_MON_DAY_YR: Intl.DateTimeFormatOptions = { month: "short", day: "numeric", year: "numeric" };
const FMT_LONG_MON_YR: Intl.DateTimeFormatOptions = { month: "long", year: "numeric" };
const FMT_TIME_HM: Intl.DateTimeFormatOptions = { hour: "numeric", minute: "2-digit" };
const FMT_MON_DAY_HM: Intl.DateTimeFormatOptions = { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" };
const FMT_MON_DAY_YR_HM: Intl.DateTimeFormatOptions = { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" };

function maxMapKey(m: Map<number, number>): number {
  let max = -Infinity;
  for (const k of m.keys()) if (k > max) max = k;
  return max;
}

/** Round tick values from `min` to `max`, about `count` of them. */
export function niceTicks(min: number, max: number, count = 4): number[] {
  if (min === max) return [min];
  const raw = (max - min) / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? raw;
  const ticks: number[] = [];
  for (let v = Math.ceil(min / step) * step; v <= max + step * 1e-9; v += step) ticks.push(Number(v.toPrecision(12)));
  return ticks;
}

function formatTime(t: number, span: number, per?: Per): string {
  if (per === "year") return String(new Date(t).getFullYear());
  if (per === "month") return localeDate(t, "c:my", FMT_MON_YR);
  if (per) return localeDate(t, "c:md", FMT_MON_DAY);
  if (span < 2 * 86_400_000) return localeDate(t, "c:hm", FMT_TIME_HM);
  if (span < 400 * 86_400_000) return localeDate(t, "c:md", FMT_MON_DAY);
  return localeDate(t, "c:my", FMT_MON_YR);
}

/** How the points of a time axis are told apart in words, which the axis's few labels don't need to. */
interface TimeNames {
  /** The point's day, period or time: "Nov 16", "November 2026", "1:00 PM". */
  date(i: number): string;
  /** As a name of its own: "Nov 16", "Week of Nov 16". */
  name(i: number): string;
  /** Inside a sentence: "on Nov 16", "in the week of Nov 16", "at 1:00 PM". */
  at(i: number): string;
}

/**
 * Names the points by their period, else by day with the time of day when they have one (only the
 * time when they are all one day); the year when they span more than one.
 */
function timeNames(keys: number[], per?: Per): TimeNames {
  const n = keys.length;
  let firstYear = -1;
  let years = false;
  let clock = false;
  let firstDayKey = -1;
  let sameDay = true;
  for (let i = 0; i < n; i++) {
    const d = new Date(keys[i]);
    const y = d.getFullYear();
    if (i === 0) firstYear = y;
    else if (y !== firstYear) years = true;
    if (!per) {
      if (d.getHours() !== 0 || d.getMinutes() !== 0) clock = true;
      const dayKey = y * 400 + d.getMonth() * 32 + d.getDate();
      if (i === 0) firstDayKey = dayKey;
      else if (dayKey !== firstDayKey) sameDay = false;
    }
  }
  const oneDay = clock && sameDay;
  const cache = new Array<string | undefined>(n);
  const date = (i: number): string => {
    const hit = cache[i];
    if (hit !== undefined) return hit;
    const t = keys[i];
    let s: string;
    if (per === "year") s = String(new Date(t).getFullYear());
    else if (per === "month") s = localeDate(t, "c:lmy", FMT_LONG_MON_YR);
    else if (oneDay) s = localeDate(t, "c:hm", FMT_TIME_HM);
    else if (clock) s = years ? localeDate(t, "c:mdyhm", FMT_MON_DAY_YR_HM) : localeDate(t, "c:mdhm", FMT_MON_DAY_HM);
    else s = years ? localeDate(t, "c:mdy", FMT_MON_DAY_YR) : localeDate(t, "c:md", FMT_MON_DAY);
    cache[i] = s;
    return s;
  };
  return {
    date,
    name: (i) => (per === "week" ? `Week of ${date(i)}` : date(i)),
    at: (i) => (per === "week" ? `in the week of ${date(i)}` : `${per === "month" || per === "year" ? "in" : oneDay ? "at" : "on"} ${date(i)}`),
  };
}

/**
 * A bar from the baseline y0 to the value at y1, square at the baseline and rounded at the value;
 * square at both ends when `round` is false (a segment inside a stack).
 */
function barPath(x: number, w: number, y0: number, y1: number, round = true): string {
  if (!round) return `M${x},${y0}V${y1}H${x + w}V${y0}Z`;
  const r = Math.min(RADIUS, w / 2, Math.abs(y1 - y0));
  const s = y1 <= y0 ? 1 : -1;
  return `M${x},${y0}V${y1 + s * r}Q${x},${y1} ${x + r},${y1}H${x + w - r}Q${x + w},${y1} ${x + w},${y1 + s * r}V${y0}Z`;
}

/** `name` is the field; `label` is what to call it when the panel says so. */
export interface Series { name: string; label?: string; points: Point[] }

export interface ChartOptions {
  kind: "line" | "bar";
  /** Pixel width the chart will be shown at, so its text stays at its CSS size. */
  width: number;
  unit?: string;
  decimals?: number;
  /** A series' value as text in the panel's `format`; undefined leaves it to `unit` and `decimals`. */
  format?(value: number, series: number): string | undefined;
  /** Grouped by period: axis labels name the period. */
  per?: Per;
  /** The text of a category on the x axis (not a time axis). */
  category?(x: unknown): string;
  /** Selection hook: called with each bar drawn, the x value it stands for, and what the bar says (its x and value). */
  mark?(el: SVGElement, x: unknown, label: string): void;
  /** A dashed line at this value, labelled in a gutter right of the plot, inside the axis range. */
  goal?: number;
  /** Bars of several series become one bar each, their total, with the parts told above. */
  stack?: boolean;
  /** With `compare: previous`: each x's value over the window before, as a quiet tick across its bar of the first series, and what to call it in words. */
  before?: { name: string; points: Point[] };
  /** The moment it is: the last bar of a time axis is the current one while its period holds this. */
  now?: Date;
  /** What the chart is called in its summary for screen readers; else what it plots. */
  title?: string;
  /** The date window the chart covers ("last 6 months"), said after its name. */
  window?: string;
  /** What the x axis is, heading its column in the table of points. */
  xName?: string;
  /** What it says when there is nothing to draw; else that there is no data to chart yet. */
  empty?: string;
  /** Internal cache of screen-reader summary & table across resize redraws. */
  srCache?: { summary?: string; box?: HTMLElement };
  /** Registers an in-place width-only resize handler to avoid full SVG/DOM teardown on resize. */
  onResize?: (fn: (width: number) => void) => void;
}

/** Each x's total across the series. */
function totalsOf(values: Map<number, number>[]): Map<number, number> {
  const totals = new Map<number, number>();
  for (const byIndex of values) for (const [i, y] of byIndex) totals.set(i, (totals.get(i) ?? 0) + y);
  return totals;
}

/** A colour swatch and name; text keeps the text colour, the swatch carries the series colour. */
export function legendItem(parent: HTMLElement, colour: string, name: string): HTMLElement {
  const item = parent.createSpan({ cls: "gz-legend-item" });
  item.createSpan({ cls: `gz-swatch ${colour}` });
  item.createSpan({ cls: "gz-legend-name", text: name });
  return item;
}

/** Draws the chart; with nothing to draw, says so instead and gives back the line that says it. */
export function renderChart(parent: HTMLElement, series: Series[], opts: ChartOptions): HTMLElement | undefined {
  let W = Math.max(280, Math.round(opts.width));
  // A group only in the window before still has its place on the x axis, to hold its tick.
  const lists = series.map((s) => s.points);
  if (opts.before) lists.push(opts.before.points);
  let totalPts = 0;
  for (let s = 0; s < lists.length; s++) totalPts += lists[s].length;
  if (totalPts === 0) return parent.createDiv({ cls: "gz-empty", text: opts.empty ?? "No data to chart yet." });
  // One shared x axis: times in order, or categories in the order they first appear.
  let isTime = true;
  const seriesTimes: number[][] = [];
  for (let s = 0; s < lists.length && isTime; s++) {
    const pts = lists[s];
    const ts = new Array<number>(pts.length);
    for (let j = 0; j < pts.length; j++) {
      const t = toTime(pts[j].x);
      if (t === undefined) { isTime = false; break; }
      ts[j] = t;
    }
    if (isTime) seriesTimes.push(ts);
  }
  const keys: (number | string)[] = [];
  const label = new Map<number | string, unknown>();
  if (isTime) {
    for (let s = 0; s < lists.length; s++) {
      const pts = lists[s];
      const ts = seriesTimes[s];
      for (let j = 0; j < pts.length; j++) {
        const k = ts[j];
        if (!label.has(k)) { label.set(k, pts[j].x); keys.push(k); }
      }
    }
    (keys as number[]).sort((a, b) => a - b);
  } else {
    for (let s = 0; s < lists.length; s++) {
      const pts = lists[s];
      for (let j = 0; j < pts.length; j++) {
        const k = textOf(pts[j].x ?? "");
        if (!label.has(k)) { label.set(k, pts[j].x); keys.push(k); }
      }
    }
  }
  const index = new Map<number | string, number>();
  for (let i = 0; i < keys.length; i++) index.set(keys[i], i);
  const n = keys.length;

  // Each series' values by x position; a missing value leaves a gap (bars) or is joined across (lines).
  const byPosition = (pts: Point[], si: number) => {
    const byIndex = new Map<number, number>();
    if (isTime) {
      const ts = seriesTimes[si];
      for (let j = 0; j < pts.length; j++) byIndex.set(index.get(ts[j])!, pts[j].y);
    } else {
      for (let j = 0; j < pts.length; j++) byIndex.set(index.get(textOf(pts[j].x ?? ""))!, pts[j].y);
    }
    return byIndex;
  };
  const values = series.map((s, si) => byPosition(s.points, si));
  const before = opts.before ? byPosition(opts.before.points, series.length) : undefined;
  const isLine = opts.kind === "line";
  const stacked = !isLine && !!opts.stack && series.length > 1;
  // A bar chart of one series, or a stack, draws one bar per x: the value, or the total.
  const totals = stacked ? totalsOf(values) : values[0];
  const oneBar = !isLine && (stacked || series.length === 1);

  let yMin = Infinity, yMax = -Infinity;
  if (stacked) {
    yMin = 0; yMax = 0;
    for (const v of totals.values()) {
      if (v < yMin) yMin = v;
      if (v > yMax) yMax = v;
    }
  } else {
    for (let s = 0; s < series.length; s++) {
      const pts = series[s].points;
      for (let j = 0; j < pts.length; j++) {
        const v = pts[j].y;
        if (v < yMin) yMin = v;
        if (v > yMax) yMax = v;
      }
    }
    if (!Number.isFinite(yMin)) [yMin, yMax] = extent([]);
  }
  for (const v of before?.values() ?? []) { yMin = Math.min(yMin, v); yMax = Math.max(yMax, v); }
  if (opts.goal !== undefined) { yMin = Math.min(yMin, opts.goal); yMax = Math.max(yMax, opts.goal); }
  if (!isLine) { yMin = Math.min(0, yMin); yMax = Math.max(0, yMax); }
  if (yMin === yMax) { yMin -= 1; yMax += 1; }
  const pad = (yMax - yMin) * 0.08;
  if (isLine) { yMin -= pad; yMax += pad; } else { yMax += pad; }

  const fmt = (v: number, s = 0) => opts.format?.(v, s) ?? formatValue(v, opts.decimals) + (opts.unit ? ` ${opts.unit}` : "");
  // The last point of each line; the first series' value is written beside it.
  const ends = isLine ? values.map((byIndex) => {
    if (byIndex.size === 0) return undefined;
    const i = maxMapKey(byIndex);
    const y = byIndex.get(i);
    return y === undefined ? undefined : { i, y };
  }) : [];
  const end = ends[0];
  const endText = end && fmt(end.y);
  const goalText = opts.goal === undefined ? undefined : isLine ? `Goal ${fmt(opts.goal)}` : `${fmt(opts.goal)} goal`;
  // Labels at the end of the plot get a gutter of their own, so they never sit on bars or the line.
  const room = (text: string | undefined, em: number) => (text ? Math.ceil(text.length * em) + 14 : R);
  const right = Math.max(goalText ? GUTTER : R, room(goalText, 6.4), room(endText, 7.2));

  const span = isTime ? (keys[n - 1] as number) - (keys[0] as number) : n - 1;
  let bandW = (W - L - right) / n;
  const pos = (i: number) => (isTime ? (keys[i] as number) - (keys[0] as number) : i);
  const sx = (i: number) => !isLine || span === 0 ? L + bandW * (i + 0.5) : L + (pos(i) / span) * (W - L - right);
  const sy = (y: number) => T + (1 - (y - yMin) / (yMax - yMin)) * (H - T - B);
  const xLabel = (i: number) => (isTime ? formatTime(keys[i] as number, span, opts.per) : opts.category?.(label.get(keys[i])) ?? textOf(label.get(keys[i]) ?? ""));
  const name = (s: number) => series[s].label ?? series[s].name;
  // Several series take the chart palette in a fixed order; one is drawn in ink and pencil.
  const colour = (s: number) => (series.length === 1 ? "" : `gz-s${s + 1}`);
  const classes = (...cls: (string | false)[]) => cls.filter(Boolean).join(" ");
  /** Whether the period of the bar at i holds the present: only the last bar of a time axis can. */
  const current = (i: number) => {
    if (!isTime || i !== n - 1 || opts.now === undefined) return false;
    const per = opts.per ?? "day";
    const start = periodStart(keys[i] as number, per);
    return +opts.now >= start && +opts.now < shiftPeriod(start, per, 1);
  };

  const times = isTime ? timeNames(keys as number[], opts.per) : undefined;
  /** A point's x in words, more exactly than the axis labels it: for a bar's name and the table of points. */
  const pointName = (i: number) => times?.name(i) ?? xLabel(i);
  /** Each series' value at i, by name, for a stack's bar. */
  const parts = (i: number) => values.flatMap((byIndex, s) => {
    const y = byIndex.get(i);
    return y === undefined ? [] : [`${name(s)} ${fmt(y, s)}`];
  }).join(", ");
  /** The first series' value at i over the window before, in words after its own: ", before $60.00". */
  const wasWords = (i: number) => {
    const b = before?.get(i);
    return b === undefined ? "" : `, ${opts.before!.name} ${fmt(b)}`;
  };

  const wrap = parent.createDiv({ cls: "gz-chart" });
  const root = svg("svg", { viewBox: `0 0 ${W} ${H}`, class: "gz-chart-svg" }, wrap);
  if (opts.mark) roving(wrap, LEFT_RIGHT);

  const gridlines: SVGLineElement[] = [];
  for (const t of niceTicks(yMin, yMax)) {
    const y = sy(t);
    gridlines.push(svg("line", { x1: L, x2: W - right, y1: y, y2: y, class: "gz-gridline" }, root));
    svg("text", { x: L - 8, y: y + 4, class: "gz-axis", "text-anchor": "end" }, root).textContent = opts.format?.(t, 0) ?? formatValue(t);
  }
  const drawXLabels = (before?: Element | null): SVGTextElement[] => {
    // Bars each get a label while they fit (a date needs about 52 px); otherwise the ends and middle.
    const labelIdx = !isLine && n <= 12 && (!isTime || bandW >= 52) ? keys.map((_, i) => i)
      : n <= 1 ? [0] : [0, Math.floor((n - 1) / 2), n - 1];
    const every = labelIdx.length > 3;
    const out: SVGTextElement[] = [];
    const doc = root.ownerDocument;
    for (const i of new Set(labelIdx)) {
      const anchor = every ? "middle" : i === 0 ? "start" : i === n - 1 ? "end" : "middle";
      const el = doc.createElementNS(NS, "text");
      el.setAttribute("x", String(sx(i)));
      el.setAttribute("y", String(H - 6));
      el.setAttribute("class", "gz-axis");
      el.setAttribute("text-anchor", anchor);
      if (before) el.setAttribute("aria-hidden", "true");
      el.textContent = xLabel(i);
      if (before) root.insertBefore(el, before);
      else root.appendChild(el);
      out.push(el);
    }
    return out;
  };
  let xLabelEls = drawXLabels();

  const barAt = new Map<number, SVGElement>();
  const barIndex = new WeakMap<EventTarget, number>();
  const oneBarRefs: { el: SVGPathElement; i: number; y: number }[] = [];
  const multiBarRefs: { el: SVGPathElement; i: number; s: number; y: number }[] = [];
  const zeroY = sy(0);
  const firstMark = root.lastElementChild;
  if (isLine) {
    values.forEach((byIndex, s) => {
      const pts = [...byIndex].sort((a, b) => a[0] - b[0]);
      if (pts.length === 0) return;
      const d = pts.map(([i, y], j) => `${j ? "L" : "M"}${sx(i).toFixed(1)},${sy(y).toFixed(1)}`).join("");
      if (series.length === 1) {
        const base = sy(yMin);
        const [first, last] = [pts[0][0], pts[pts.length - 1][0]];
        svg("path", { d: `${d}L${sx(last).toFixed(1)},${base}L${sx(first).toFixed(1)},${base}Z`, class: "gz-area" }, root);
      }
      svg("path", { d, class: classes("gz-line", colour(s)) }, root);
    });
  } else if (oneBar) {
    const w = Math.max(1, Math.min(BAR_MAX, bandW - GAP));
    // Left to right, not in the data's order, so the arrow keys step through the bars as they are seen.
    for (let i = 0; i < n; i++) {
      const y = totals.get(i);
      if (y === undefined || y === 0) continue;
      const over = opts.goal !== undefined && y > opts.goal;
      const bar = svg("path", { d: barPath(sx(i) - w / 2, w, zeroY, sy(y)), class: classes("gz-bar", current(i) && "is-now", over && "is-over") }, root);
      barAt.set(i, bar);
      barIndex.set(bar, i);
      oneBarRefs.push({ el: bar, i, y });
      opts.mark?.(bar, label.get(keys[i]), `${pointName(i)}: ${fmt(y)}${stacked ? ` (${parts(i)})` : wasWords(i)}`);
    }
  } else {
    const m = series.length;
    const w = Math.max(1, Math.min(BAR_MAX, (bandW - GAP * m) / m));
    // Left to right, so the arrow keys step through the bars in the order they are seen.
    for (let i = 0; i < n; i++) {
      for (let s = 0; s < values.length; s++) {
        const y = values[s].get(i);
        if (y === undefined || y === 0) continue;
        const x = sx(i) - (m * w + (m - 1) * GAP) / 2 + s * (w + GAP);
        const bar = svg("path", { d: barPath(x, w, zeroY, sy(y)), class: classes("gz-bar", colour(s)) }, root);
        multiBarRefs.push({ el: bar, i, s, y });
        opts.mark?.(bar, label.get(keys[i]), `${pointName(i)}, ${name(s)}: ${fmt(y, s)}${s === 0 ? wasWords(i) : ""}`);
      }
    }
  }
  const xLabelAnchor = firstMark?.nextElementSibling ?? null;

  let goalLine: SVGLineElement | undefined;
  if (opts.goal !== undefined) {
    const y = sy(opts.goal);
    goalLine = svg("line", { x1: L, x2: W - right, y1: y, y2: y, class: "gz-goal" }, root);
  }
  /** Where the first series' bar at i spans, at the chart's width now. */
  const firstBar = (i: number): [number, number] => {
    const m = oneBar ? 1 : series.length;
    const w = Math.max(1, Math.min(BAR_MAX, (bandW - GAP * m) / m));
    const x = sx(i) - (m * w + (m - 1) * GAP) / 2;
    return [x, x + w];
  };
  // The window before is a tick drawn as the goal is, across the bar it was: quiet beside the bar now.
  const ticks: { el: SVGLineElement; i: number }[] = [];
  if (!isLine) {
    for (const [i, b] of before ?? []) {
      const [x1, x2] = firstBar(i);
      ticks.push({ el: svg("line", { x1, x2, y1: sy(b), y2: sy(b), class: "gz-goal gz-before" }, root), i });
    }
  }
  const hoverDots = isLine ? series.map((_, s) => svg("circle", { r: 4, class: classes("gz-hover-dot", colour(s)), visibility: "hidden" }, root)) : [];
  if (isLine) {
    ends.forEach((e, s) => {
      if (e) svg("circle", { cx: sx(e.i), cy: sy(e.y), r: 4.5, class: classes("gz-dot", colour(s)) }, root);
    });
  }
  // The end label and the goal's share the gutter; a line ending near its goal parts them around their midpoint.
  let endY = end ? sy(end.y) + 4 : 0;
  let goalY = opts.goal === undefined ? 0 : sy(opts.goal) + 4;
  if (end && goalText && Math.abs(endY - goalY) < 14) {
    const mid = (endY + goalY) / 2;
    [endY, goalY] = endY <= goalY ? [mid - 7, mid + 7] : [mid + 7, mid - 7];
  }
  if (end) svg("text", { x: sx(end.i) + 9, y: endY, class: "gz-end-label" }, root).textContent = endText!;
  let goalLabelEl: SVGTextElement | undefined;
  if (goalText) {
    goalLabelEl = svg("text", { x: W - right + 8, y: goalY, class: "gz-goal-label" }, root);
    goalLabelEl.textContent = goalText;
  }

  // Above the chart, the point shown (the last, or the one under the pointer). A stack tells the
  // composition of its bar: when and total, a strip of the parts, then each part with its value.
  // Several series, or one the panel names, get a legend that carries each value; one unnamed
  // series, a readout.
  const cursor = isLine || !oneBar ? svg("line", { y1: T, y2: H - B, class: "gz-cursor", visibility: "hidden" }, root) : undefined;
  let showValues: (i: number) => void;
  if (stacked) {
    const head = createDivBefore(wrap, root, "gz-stack-head");
    const when = head.createSpan({ cls: "gz-stack-when" });
    const total = head.createSpan({ cls: "gz-stack-total" });
    const strip = createDivBefore(wrap, root, "gz-strip");
    const legend = createDivBefore(wrap, root, "gz-legend");
    const cells = series.map((_, s) => legendItem(legend, colour(s), name(s)).createSpan({ cls: "gz-legend-value" }));
    showValues = (i) => {
      const sum = totals.get(i) ?? 0;
      when.textContent = opts.per === "week" ? `Week of ${xLabel(i)}` : xLabel(i);
      total.empty();
      total.createEl("b", { text: fmt(sum) });
      if (opts.goal !== undefined) total.createSpan({ cls: "gz-stack-of", text: ` of ${fmt(opts.goal)}` });
      if (opts.goal !== undefined && sum > opts.goal) total.createSpan({ cls: "gz-stack-over", text: ` · ${fmt(sum - opts.goal)} over` });
      strip.empty();
      values.forEach((byIndex, s) => {
        const y = byIndex.get(i);
        if (y !== undefined && y > 0) strip.createSpan({ cls: colour(s) }).style.flexGrow = String(y);
        cells[s].textContent = y === undefined ? "–" : fmt(y, s);
        cells[s].parentElement!.classList.toggle("gz-zero", !y);
      });
    };
  } else if (series.length > 1 || series[0].label !== undefined) {
    const legend = createDivBefore(wrap, root, "gz-legend");
    const at = legend.createSpan({ cls: "gz-legend-at" });
    const cells = series.map((_, s) => legendItem(legend, colour(s), name(s)).createSpan({ cls: "gz-legend-value" }));
    showValues = (i) => {
      at.textContent = xLabel(i);
      values.forEach((byIndex, s) => {
        const y = byIndex.get(i);
        cells[s].textContent = y === undefined ? "–" : fmt(y, s);
        cells[s].parentElement!.classList.toggle("gz-zero", !y);
      });
    };
  } else {
    const readout = createDivBefore(wrap, root, "gz-readout");
    const xSpan = readout.createSpan();
    let ySpan: HTMLSpanElement | undefined;
    showValues = (i) => {
      xSpan.textContent = xLabel(i);
      const y = values[0].get(i);
      if (y !== undefined) {
        ySpan ??= readout.createSpan();
        ySpan.textContent = ` · ${fmt(y)}${wasWords(i)}`;
      } else if (ySpan) {
        ySpan.remove();
        ySpan = undefined;
      }
    };
  }
  let hovered: SVGElement | undefined;
  let lastShown: number | undefined | null = null;
  // A group only in the window before has a tick and no value: the point shown by default is the last with one.
  let last = n - 1;
  while (before && last > 0 && values.every((v) => v.get(last) === undefined)) last--;
  /** Shows the point at x position i, as under the pointer; none shows the last one. */
  const showPoint = (i?: number) => {
    if (i === lastShown) return;
    lastShown = i;
    showValues(i ?? last);
    hovered?.classList.remove("is-hover");
    hovered = i === undefined ? undefined : barAt.get(i);
    hovered?.classList.add("is-hover");
    cursor?.setAttribute("visibility", i === undefined ? "hidden" : "visible");
    if (i !== undefined) {
      const xStr = String(sx(i));
      cursor?.setAttribute("x1", xStr);
      cursor?.setAttribute("x2", xStr);
    }
    hoverDots.forEach((dot, s) => {
      const y = i === undefined ? undefined : values[s].get(i);
      dot.setAttribute("visibility", y === undefined ? "hidden" : "visible");
      if (i !== undefined && y !== undefined) {
        dot.setAttribute("cx", String(sx(i)));
        dot.setAttribute("cy", String(sy(y)));
      }
    });
  };
  showPoint();
  let cachedBox: DOMRect | undefined;
  root.addEventListener("pointerenter", () => { cachedBox = root.getBoundingClientRect(); });
  root.addEventListener("pointermove", (e) => {
    const box = cachedBox ?? root.getBoundingClientRect();
    const px = ((e.clientX - box.left) / box.width) * W;
    let best: number;
    if (!isLine || span === 0) {
      best = Math.max(0, Math.min(n - 1, Math.floor((px - L) / bandW)));
    } else if (!isTime) {
      best = Math.max(0, Math.min(n - 1, Math.round(((px - L) / (W - L - right)) * span)));
    } else {
      const target = (keys[0] as number) + ((px - L) / (W - L - right)) * span;
      let lo = 0, hi = n - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if ((keys[mid] as number) < target) lo = mid + 1;
        else hi = mid;
      }
      best = lo > 0 && Math.abs((keys[lo - 1] as number) - target) <= Math.abs((keys[lo] as number) - target) ? lo - 1 : lo;
    }
    showPoint(best);
  });
  // A bar under the pointer or focused is the point shown, wherever in its band the pointer is.
  const showBar = (e: Event) => {
    const at = e.target ? barIndex.get(e.target) : undefined;
    if (at !== undefined) showPoint(at);
  };
  root.addEventListener("pointerover", showBar);
  root.addEventListener("pointerleave", () => { cachedBox = undefined; showPoint(); });
  // The focus is listened for around the chart: Chromium puts an SVG element that listens for it in the Tab order.
  wrap.addEventListener("focusin", showBar);
  wrap.addEventListener("focusout", () => showPoint());

  // For screen readers: a sentence of what the chart shows, and a table of every point.
  if (opts.srCache?.summary !== undefined && opts.srCache.box) {
    describeChart(root, opts.srCache.summary, undefined, opts.srCache.box);
  } else {
    const names = listed(series.map((_, s) => name(s)));
    const title = opts.title ?? (isTime ? `${names}${opts.per ? ` by ${opts.per}` : ""}` : `${names}${opts.xName ? ` by ${opts.xName}` : ""}`);
    const totalled = stacked || series.length === 1 ? totals : undefined;
    const goal = opts.goal === undefined ? "" : `, goal ${plain(opts.goal)}`;
    // Over time, several series are told by their latest values, and a stack by the parts of its latest bar.
    const latest = times && (stacked || !totalled) ? `; latest ${latestValues()}` : "";
    const summary = `${title}${opts.window ? `, ${opts.window}` : ""}: ${totalled ? oneSeries(totalled) : manySeries()}${goal}${latest}`;
    const box = describeChart(root, summary, {
      caption: title,
      head: [opts.xName ?? "x", ...series.map((_, s) => name(s)), ...(stacked ? ["Total"] : []), ...(opts.before ? [opts.before.name] : [])],
      rows: keys.map((_, i) => [
        pointName(i),
        ...values.map((byIndex, s) => {
          const y = byIndex.get(i);
          return y === undefined ? "–" : fmt(y, s);
        }),
        ...(stacked ? [fmt(totals.get(i) ?? 0)] : []),
        ...(before ? [before.has(i) ? fmt(before.get(i)!) : "–"] : []),
      ]),
    });
    if (opts.srCache) {
      opts.srCache.summary = summary;
      opts.srCache.box = box;
    }
  }

  if (!isLine) {
    opts.onResize?.((nextWidth: number) => {
      const nextW = Math.max(280, Math.round(nextWidth));
      if (nextW === W) return;
      W = nextW;
      bandW = (W - L - right) / n;
      cachedBox = undefined;
      root.setAttribute("viewBox", `0 0 ${W} ${H}`);
      const x2Str = String(W - right);
      for (let i = 0; i < gridlines.length; i++) gridlines[i].setAttribute("x2", x2Str);
      if (goalLine) goalLine.setAttribute("x2", x2Str);
      if (goalLabelEl) goalLabelEl.setAttribute("x", String(W - right + 8));
      for (let i = 0; i < xLabelEls.length; i++) xLabelEls[i].remove();
      xLabelEls = drawXLabels(xLabelAnchor);
      if (oneBar) {
        const w = Math.max(1, Math.min(BAR_MAX, bandW - GAP));
        for (let k = 0; k < oneBarRefs.length; k++) {
          const b = oneBarRefs[k];
          b.el.setAttribute("d", barPath(sx(b.i) - w / 2, w, zeroY, sy(b.y)));
        }
      } else {
        const m = series.length;
        const w = Math.max(1, Math.min(BAR_MAX, (bandW - GAP * m) / m));
        const groupHalf = (m * w + (m - 1) * GAP) / 2;
        const stepX = w + GAP;
        for (let k = 0; k < multiBarRefs.length; k++) {
          const b = multiBarRefs[k];
          b.el.setAttribute("d", barPath(sx(b.i) - groupHalf + b.s * stepX, w, zeroY, sy(b.y)));
        }
      }
      for (const t of ticks) {
        const [x1, x2] = firstBar(t.i);
        t.el.setAttribute("x1", String(x1));
        t.el.setAttribute("x2", String(x2));
      }
      if (lastShown !== null && lastShown !== undefined) {
        const curIdx = lastShown;
        lastShown = null;
        showPoint(curIdx);
      }
    });
  }

  /** A value without the panel's unit, after the first two have said it; a `format` keeps its own symbols. */
  function plain(v: number, s = 0): string {
    return opts.format?.(v, s) ?? formatValue(v, opts.decimals);
  }
  function noun(count: number): string {
    if (opts.per) return count === 1 ? opts.per : `${opts.per}s`;
    if (isTime) return count === 1 ? "entry" : "entries";
    return count === 1 ? "group" : "groups";
  }
  /**
   * One value at each x (one series, or a stack's totals): over time, how many, the first and the
   * last with when, then the lowest and highest unless those were just said; categories by name,
   * or the highest and lowest of many.
   */
  function oneSeries(byIndex: Map<number, number>): string {
    const pts = [...byIndex].sort((a, b) => a[0] - b[0]);
    const count = `${pts.length} ${noun(pts.length)}`;
    // A group with a tick for the window before but no bar now is said too, as the chart shows it.
    const gone: [number, string][] = !times && before ? [...before].filter(([i]) => !byIndex.has(i)).map(([i, b]) => [i, `${xLabel(i)} none (${opts.before!.name} ${fmt(b)})`]) : [];
    if (!pts.length) return gone.length && gone.length <= NAMED ? gone.sort((a, b) => a[0] - b[0]).map(([, w]) => w).join(", ") : count;
    let lo = pts[0], hi = pts[0];
    for (let i = 1; i < pts.length; i++) {
      const pt = pts[i];
      if (pt[1] < lo[1]) lo = pt;
      if (pt[1] >= hi[1]) hi = pt;
    }
    if (!times) {
      const was = (i: number) => (before?.has(i) ? ` (${opts.before!.name} ${fmt(before.get(i)!)})` : "");
      if (pts.length + gone.length <= NAMED) return [...pts.map(([i, y]): [number, string] => [i, `${xLabel(i)} ${fmt(y)}${was(i)}`]), ...gone].sort((a, b) => a[0] - b[0]).map(([, w]) => w).join(", ");
      return `${count}, highest ${xLabel(hi[0])} ${fmt(hi[1])}, lowest ${xLabel(lo[0])} ${fmt(lo[1])}`;
    }
    const [first, last] = [pts[0], pts[pts.length - 1]];
    if (pts.length === 1) return `${count}, ${fmt(first[1])} ${times.at(first[0])}`;
    const ends = [first[1], last[1]];
    const extremes = [
      ...(ends.includes(lo[1]) ? [] : [`lowest ${plain(lo[1])}`]),
      ...(ends.includes(hi[1]) ? [] : [`highest ${plain(hi[1])}`]),
    ];
    return [`${count} from ${fmt(first[1])} ${times.at(first[0])} to ${fmt(last[1])} ${times.at(last[0])}`, ...extremes].join(", ");
  }
  /** Several series side by side: the span of time they cover, or the categories by name. */
  function manySeries(): string {
    const count = `${n} ${noun(n)}`;
    if (!times) {
      const shown = keys.slice(0, NAMED).map((_, i) => xLabel(i));
      return `${count}: ${listed(n > NAMED ? [...shown, `${n - NAMED} more`] : shown)}`;
    }
    return n === 1 ? `${count}, ${times.at(0)}` : `${count} from ${times.date(0)} to ${times.date(n - 1)}`;
  }
  /** Each series' last value; for a stack, its parts at its last bar. */
  function latestValues(): string {
    if (stacked) return parts(maxMapKey(totals));
    return values.flatMap((byIndex, s) => {
      if (byIndex.size === 0) return [];
      return [`${name(s)} ${fmt(byIndex.get(maxMapKey(byIndex))!, s)}`];
    }).join(", ");
  }
}

function createDivBefore(parent: HTMLElement, before: Element, cls: string): HTMLElement {
  const el = parent.createDiv({ cls });
  parent.insertBefore(el, before);
  return el;
}

/** Builds an O(1) lookup from stringified x value to its first backing row (or synthesized fallback). */
function buildRowLookup(data: unknown, x: string, series: Series[]): (at: unknown) => Row {
  const byX = new Map<string, Row>();
  if (Array.isArray(data)) {
    const getX = compilePath(x);
    for (let i = 0; i < data.length; i++) {
      const r: unknown = data[i];
      if (r !== null && typeof r === "object") {
        const key = String(getX(r));
        if (!byX.has(key)) byX.set(key, r as Row);
      }
    }
  }
  let seriesByX: Map<unknown, number>[] | undefined;
  return (at: unknown): Row => {
    const found = byX.get(String(at));
    if (found) return found;
    if (!seriesByX) {
      seriesByX = series.map((s) => {
        const m = new Map<unknown, number>();
        for (let i = 0; i < s.points.length; i++) {
          const pt = s.points[i];
          if (!m.has(pt.x)) m.set(pt.x, pt.y);
        }
        return m;
      });
    }
    const row: Row = { [x]: at };
    for (let s = 0; s < series.length; s++) row[series[s].name] = seriesByX[s].get(at) ?? null;
    return row;
  };
}

/** The series a chart draws: its y, else the columns of its `agg` set. */
function drawnSeries(p: Panel): string[] {
  const ys = seriesNames(p);
  return ys.length ? ys : aggColumns(p)?.map((c) => c.name) ?? [];
}

/** `stack: true` stacks a y list; `stack: <field>` splits the one y of each group's bar by the field. */
function stackErrors(p: Panel, ys: string[]): string[] {
  if (p.stack === true) return ys.length < 2 ? ["stack needs two or more y series"] : [];
  if (typeof p.stack !== "string") return [];
  if (!p.group) return [`stack: ${p.stack} needs group, e.g. group: at with per: week`];
  return ys.length > 1 ? [`stack: ${p.stack} splits one y; give y one field`] : [];
}

/** A bar stacked by a field: one series per part, in the order groupRows gave the parts columns. */
function partSeries(p: Panel, data: unknown, x: string, by: string): Series[] {
  const prefix = partColumn(by, "");
  return Object.keys(rowsOf(data)[0] ?? {}).filter((k) => k.startsWith(prefix)).map((name) => {
    const part = name.slice(prefix.length);
    const label = part === NONE ? "None" : part === OTHER ? "Other" : mapped(p, by, part) ?? part;
    return { name, label, points: seriesOf(data, x, name) };
  });
}

function chartView(kind: "line" | "bar"): ViewDef {
  return {
    id: kind,
    keys: [...DATA_KEYS, ...GROUP_KEYS, "x", "y", "agg", "of", "label", "unit", "decimals", "format", "labels", "values", "goal", "alert", "empty", ...(kind === "bar" ? ["select", "detail", "stack", "compare"] : [])],
    span: 4,
    needsSource: true,
    validate(p: Panel) {
      const ys = drawnSeries(p);
      const many = ys.length > MAX_SERIES ? [`at most ${MAX_SERIES} series in ${seriesNames(p).length ? "y" : "agg"}`] : [];
      const other = [...formatErrors(p), ...stackErrors(p, ys), ...groupedCompareErrors(p)];
      if (p.group) return [...(p.x ? ["leave out x: the x axis is the group"] : []), ...groupedTotals(p, ys, "y"), ...many, ...other];
      return [...(p.x && ys.length ? [] : [`${kind} needs x and y`]), ...groupedTotals(p, [], "y"), ...many, ...other];
    },
    examples: [
      { panel: { view: kind, source: "weights", x: "at", y: "weight", unit: "kg" } },
      { panel: { view: kind, source: "https://api.example.com/hourly", pick: "hourly", x: "time", y: ["temperature_2m", "humidity"], format: { temperature_2m: "0.0 °C", humidity: "0 %" } } },
      { panel: { view: kind, source: "weights", x: "at", y: "weight", unit: "kg", goal: 70 } },
      { panel: { view: kind, source: "weights", x: "at", y: "weight", goal: "light" }, errors: ['"goal" has the wrong type (expected number)'] },
      { panel: { view: kind, source: "weights", x: "at", y: "weight", format: "kilos" }, errors: ['format "kilos" isn\'t a number pattern or one of date, time, datetime, relative, until, duration, bytes'] },
      { panel: { view: kind, source: "https://api.example.com/daily", pick: "daily", x: "time", y: ["temperature_2m_max", "temperature_2m_min"], labels: { temperature_2m_max: "High", temperature_2m_min: "Low" } } },
      { panel: { view: kind, source: "weights", x: "at", y: "weight", labels: "Weight" }, errors: ['"labels" has the wrong type (expected a set of name: text)'] },
      { panel: { view: kind, source: "notes", from: "Health", group: "kind", values: { kind: { dr: "Doctor" } } } },
      { panel: { view: kind, source: "notes", from: "Health", group: "kind", values: { kind: "Doctor" } }, errors: ['"values" has the wrong type (expected a set of field: {value: text})'] },
      { panel: { view: kind, source: "https://api.example.com/hourly", pick: "hourly", x: "time", y: ["temperature_2m", "apparent_temperature"] } },
      { panel: { view: kind, source: "sessions", group: "at", per: "week", y: "minutes", agg: "sum", where: { at: "last 8 weeks" } } },
      { panel: { view: kind, source: "notes", from: "Books", group: "genre" } },
      { panel: { view: kind, source: "weights", x: "at" }, errors: [`${kind} needs x and y`] },
      { panel: { view: kind, source: "sessions", group: "at", per: "week", y: "minutes" }, errors: ["group with y needs agg (sum, avg, min, max, first or last)"] },
      { panel: { view: kind, source: "sessions", group: "at", x: "at" }, errors: ["leave out x: the x axis is the group"] },
      { panel: { view: kind, source: "s", x: "t", y: ["a", "b", "c", "d", "e", "f", "g"] }, errors: [`at most ${MAX_SERIES} series in y`] },
      kind === "bar"
        ? { panel: { view: kind, source: "notes", from: "Books", group: "genre", select: "genre" } }
        : { panel: { view: kind, source: "weights", x: "at", y: "weight", select: "day" }, errors: ['"select" doesn\'t apply to line'] },
      ...(kind === "bar" ? [
        { panel: { view: kind, source: "spending", group: "at", per: "week", y: ["food", "rent"], agg: "sum", stack: true } },
        { panel: { view: kind, source: "spending", group: "at", per: "week", y: "food", agg: "sum", stack: true }, errors: ["stack needs two or more y series"] },
        { panel: { view: kind, source: "spending", group: "category", stack: true }, errors: ["stack needs two or more y series"] },
        { panel: { view: kind, source: "spending", group: "at", per: "week", y: "amount", agg: "sum", stack: "category" } },
        { panel: { view: kind, source: "spending", x: "at", y: "amount", stack: "category" }, errors: ["stack: category needs group, e.g. group: at with per: week"] },
        { panel: { view: kind, source: "spending", group: "at", per: "week", y: ["food", "rent"], agg: "sum", stack: "category" }, errors: ["stack: category splits one y; give y one field"] },
        { panel: { view: kind, source: "spending", group: "category", y: "amount", agg: "sum", detail: "{category}: {amount} over {count} entries" } },
        { panel: { view: kind, source: "decisions", group: "confidence", agg: "share", of: { outcome: "right" } } },
        { panel: { view: kind, source: "decisions", group: "confidence", y: "hit", agg: "share", of: { outcome: "right" } }, errors: ['agg: share gives each group its share; use share in y, not "hit"'] },
      ] : [
        { panel: { view: kind, source: "weights", x: "at", y: ["a", "b"], stack: true }, errors: ['"stack" doesn\'t apply to line'] },
        { panel: { view: kind, source: "spending", group: "at", per: "week", y: "amount", agg: "sum", stack: "category" }, errors: ['"stack" doesn\'t apply to line'] },
        { panel: { view: kind, source: "weights", x: "at", y: "weight", detail: "{weight} on {at}" }, errors: ['"detail" doesn\'t apply to line'] },
      ]),
    ],
    mount(el, p, ctx, key): PanelHandle {
      let last: unknown;
      let width: number | undefined;
      let prepared: { series: Series[]; before?: Point[]; lookup?: (at: unknown) => Row; hasRows: boolean; srCache: { summary?: string; box?: HTMLElement } } | undefined;
      const x = p.group ?? p.x!;
      const ys = drawnSeries(p);
      const by = typeof p.stack === "string" ? p.stack : undefined;
      const canPick = kind === "bar" && picks(p, ctx);
      const prepare = (data: unknown) => {
        const series = by !== undefined ? partSeries(p, data, x, by)
          : (ys.length ? ys : ["count"]).map((y) => ({ name: y, label: labelFor(p, y), points: seriesOf(data, x, y) }));
        prepared = {
          series,
          // The column compared is the first series drawn, whose bars the window before is marked on.
          before: p.compare && series[0]?.name === comparedColumn(p) ? seriesOf(data, x, "before") : undefined,
          lookup: canPick ? buildRowLookup(data, x, series) : undefined,
          hasRows: rowsOf(data).length > 0,
          srCache: {},
        };
      };
      let resizeInPlace: ((w: number) => void) | undefined;
      const draw = () => {
        if (!prepared) prepare(last);
        const { series, before, lookup, hasRows, srCache } = prepared!;
        // Detach cached sr-only table before el.empty() so resize can re-insert it in O(1).
        if (srCache.box?.parentElement) srCache.box.remove();
        el.empty();
        heading(el, p, p.label);
        const mark = lookup ? (bar: SVGElement, at: unknown, label: string) => selectable(bar, p, ctx, lookup(at), label) : undefined;
        const format = (v: number, s: number) => {
          // Each part of a bar split by a field is some of its one y.
          const f = formatFor(p, by !== undefined ? ys[0] ?? "count" : series[s].name);
          return f === undefined ? undefined : formatWith(v, f, ctx.now);
        };
        const category = (at: unknown) => mapped(p, x, at) ?? textOf(at ?? "");
        const within = p.where?.[x];
        resizeInPlace = undefined;
        const empty = renderChart(el, series, {
          kind, unit: p.unit, decimals: p.decimals, format, category, width: width ?? ctx.width(key), per: p.per, mark, goal: p.goal, stack: !!p.stack, now: ctx.now,
          before: before && { name: labelOf(p, "before"), points: before },
          title: p.title ?? p.label, xName: labelOf(p, x), window: typeof within === "string" && dateWindow(within, ctx.now) ? within : undefined,
          // Rows with nothing to plot aren't an empty panel.
          empty: hasRows ? undefined : emptyText(p, ctx.now, "No data to chart yet."),
          srCache,
          onResize: (fn) => { resizeInPlace = fn; },
        });
        if (empty) whyEmpty(el, p, ctx, empty);
      };
      return {
        update(data) { last = data; prepare(data); draw(); },
        resize(w) {
          width = w;
          if (resizeInPlace) resizeInPlace(w);
          else draw();
        },
      };
    },
  };
}

export const line = chartView("line");
export const bar = chartView("bar");
