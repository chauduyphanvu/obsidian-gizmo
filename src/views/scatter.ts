import { compilePath, fillWith, formatValue, rowsOf, toNumber, type Row } from "../data.ts";
import { toTime } from "../time.ts";
import { display, formatErrors, formatFor, formatWith, labelOf, mapped } from "../format.ts";
import { rowsFromArrays } from "../group.ts";
import type { Panel } from "../spec.ts";
import { timeTicks } from "./axis.ts";
import { B, H, L, R, T, niceTicks, svg } from "./chart.ts";
import { LEFT_RIGHT, describeChart, emptyText, heading, picks, rove, roving, selectable, seriesNames, whyEmpty } from "./common.ts";
import { DATA_KEYS } from "../keys.ts";
import type { PanelCtx, PanelHandle, ViewDef } from "./registry.ts";

const NS = "http://www.w3.org/2000/svg";
const RADIUS = 3.5;
/** Most dots drawn; a few thousand are as much as a person can read, and as many as a panel can hold. */
export const MAX_DOTS = 2000;
const DAY = 86_400_000;

interface Dot { row: Row; x: number; y: number }

/**
 * The rows that can be plotted: a numeric y, and an x that is a number or, when most of them are
 * dates, a time. Returns whether the x axis is time.
 */
function dotsOf(p: Panel, data: unknown): { dots: Dot[]; isTime: boolean } {
  const y = seriesNames(p)[0];
  const rows = Array.isArray(data) ? rowsOf(data) : rowsFromArrays(data, [p.x!, y]) ?? rowsOf(data);
  const getX = compilePath(p.x);
  const getY = compilePath(y);
  const candRows: Row[] = [];
  const candY: number[] = [];
  const candTime: (number | undefined)[] = [];
  const candNum: (number | undefined)[] = [];
  let times = 0;
  let nums = 0;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const yv = toNumber(getY(row));
    if (yv === undefined) continue;
    const xv = getX(row);
    const tv = toTime(xv);
    const nv = toNumber(xv);
    if (tv !== undefined) times++;
    if (nv !== undefined) nums++;
    candRows.push(row);
    candY.push(yv);
    candTime.push(tv);
    candNum.push(nv);
  }
  const isTime = times > 0 && times >= nums;
  const xs = isTime ? candTime : candNum;
  const dots: Dot[] = [];
  for (let i = 0; i < candRows.length; i++) {
    const x = xs[i];
    if (x !== undefined) dots.push({ row: candRows[i], x, y: candY[i] });
  }
  return { dots, isTime };
}

interface ScatterDrawn {
  resize(width: number): void;
}

function drawScatter(el: HTMLElement, p: Panel, ctx: PanelCtx, data: unknown, width: number): ScatterDrawn | undefined {
  const { dots, isTime } = dotsOf(p, data);
  if (dots.length === 0) {
    whyEmpty(el, p, ctx, el.createDiv({ cls: "gz-empty", text: rowsOf(data).length ? "No data to chart yet." : emptyText(p, ctx.now, "No data to chart yet.") }));
    return undefined;
  }
  let W = Math.max(280, Math.round(width));
  // Left to right, so the arrow keys step through the dots in the order they are seen.
  const shown = dots.slice(0, MAX_DOTS).sort((a, b) => a.x - b.x);
  const rawXMin = shown[0].x;
  const rawXMax = shown[shown.length - 1].x;
  let rawYMin = Infinity, rawYMax = -Infinity;
  for (let i = 0; i < shown.length; i++) {
    const y = shown[i].y;
    if (y < rawYMin) rawYMin = y;
    if (y > rawYMax) rawYMax = y;
  }
  const [xMin, xMax] = pad([rawXMin, rawXMax], isTime ? DAY / 2 : 1, 0.04);
  const [yMin, yMax] = pad([rawYMin, rawYMax], 1, 0.08);
  const xSpan = xMax - xMin;
  const ySpan = yMax - yMin;
  const sx = (x: number) => L + ((x - xMin) / xSpan) * (W - L - R);
  const sy = (y: number) => T + (1 - (y - yMin) / ySpan) * (H - T - B);
  const [xName, yName] = [p.x!, seriesNames(p)[0]];
  const getX = compilePath(xName);
  const xFmt = formatFor(p, xName);
  const yFmt = formatFor(p, yName);
  const tickX = (v: number) => (xFmt === undefined ? formatValue(v) : formatWith(v, xFmt, ctx.now));
  const tickY = (v: number) => (yFmt === undefined ? formatValue(v) : formatWith(v, yFmt, ctx.now));
  const fmtY = (v: number) => mapped(p, yName, v) ?? (yFmt === undefined ? formatValue(v, p.decimals) + (p.unit ? ` ${p.unit}` : "") : formatWith(v, yFmt, ctx.now));
  const fmtX = (v: unknown) => mapped(p, xName, v) ?? (xFmt === undefined ? formatValue(v) : formatWith(v, xFmt, ctx.now));

  const doc = el.ownerDocument;
  const wrap = el.createDiv({ cls: "gz-chart" });
  const root = svg("svg", { viewBox: `0 0 ${W} ${H}`, class: "gz-chart-svg" }, wrap);
  roving(wrap, LEFT_RIGHT);
  const gridlines: SVGLineElement[] = [];
  for (const t of niceTicks(yMin, yMax)) {
    const yPos = sy(t);
    gridlines.push(svg("line", { x1: L, x2: W - R, y1: yPos, y2: yPos, class: "gz-gridline" }, root));
    svg("text", { x: L - 8, y: yPos + 4, class: "gz-axis", "text-anchor": "end" }, root).textContent = tickY(t);
  }
  const drawXTicks = (): SVGTextElement[] => {
    const xTicks = isTime
      ? timeTicks(xMin, xMax, Math.max(2, Math.floor((W - L - R) / 80)))
      : niceTicks(xMin, xMax, Math.max(2, Math.floor((W - L - R) / 80))).map((at) => ({ at, label: tickX(at) }));
    const out: SVGTextElement[] = [];
    for (const t of xTicks) {
      const elTick = doc.createElementNS(NS, "text");
      elTick.setAttribute("x", String(sx(t.at)));
      elTick.setAttribute("y", String(H - 6));
      elTick.setAttribute("class", "gz-axis");
      elTick.setAttribute("text-anchor", "middle");
      elTick.setAttribute("aria-hidden", "true");
      elTick.textContent = t.label;
      out.push(elTick);
    }
    return out;
  };
  let xTickEls = drawXTicks();
  for (let i = 0; i < xTickEls.length; i++) root.appendChild(xTickEls[i]);

  const readout = wrap.createDiv({ cls: "gz-readout" });
  const axes = `x: ${labelOf(p, xName)} · y: ${labelOf(p, yName)}`;
  readout.setText(axes);
  const texts = new WeakMap<Element, string>();
  const canPick = picks(p);
  const rStr = String(RADIUS);
  const circles = new Array<SVGCircleElement>(shown.length);
  for (let i = 0; i < shown.length; i++) {
    const d = shown[i];
    const text = p.item ? fillWith(p.item, d.row, (path, v) => display(p, path, v, ctx.now, "text")) : `${fmtX(getX(d.row))}, ${fmtY(d.y)}`;
    const dot = doc.createElementNS(NS, "circle");
    dot.setAttribute("cx", String(sx(d.x)));
    dot.setAttribute("cy", String(sy(d.y)));
    dot.setAttribute("r", rStr);
    dot.setAttribute("class", "gz-scatter-dot");
    const titleEl = doc.createElementNS(NS, "title");
    titleEl.textContent = text;
    dot.appendChild(titleEl);
    root.appendChild(dot);
    circles[i] = dot;
    texts.set(dot, text);
    if (canPick) {
      selectable(dot, p, ctx, d.row, text);
    } else {
      dot.setAttribute("role", "img");
      dot.setAttribute("aria-label", text);
      rove(dot);
    }
  }
  const firstDot = circles[0];
  // The dots are named one by one, so the summary says only what they add up to.
  const range = (field: string, lo: string, hi: string) => (lo === hi ? `${labelOf(p, field)} ${lo}` : `${labelOf(p, field)} from ${lo} to ${hi}`);
  const count = dots.length === 1 ? "1 point" : `${dots.length.toLocaleString()} points${dots.length > shown.length ? `, ${shown.length.toLocaleString()} drawn` : ""}`;
  describeChart(root, `${p.title ?? p.label ?? `${labelOf(p, yName)} by ${labelOf(p, xName)}`}: ${count}, ${[
    range(xName, fmtX(getX(shown[0].row)), fmtX(getX(shown[shown.length - 1].row))),
    range(yName, fmtY(rawYMin), fmtY(rawYMax)),
  ].join(", ")}`);
  // One listener each rather than a pair per dot: what the pointer or focus is on is read out. The focus
  // is listened for around the chart: Chromium puts an SVG element that listens for it in the Tab order.
  const show = (e: Event) => readout.setText(texts.get(e.target as Element) ?? axes);
  const reset = () => readout.setText(axes);
  root.addEventListener("pointerover", show);
  root.addEventListener("pointerleave", reset);
  wrap.addEventListener("focusin", show);
  wrap.addEventListener("focusout", reset);
  if (dots.length > shown.length) {
    el.createDiv({ cls: "gz-label", text: `Showing ${shown.length.toLocaleString()} of ${dots.length.toLocaleString()}` });
  }
  return {
    resize(nextWidth: number) {
      const nextW = Math.max(280, Math.round(nextWidth));
      if (nextW === W) return;
      W = nextW;
      root.setAttribute("viewBox", `0 0 ${W} ${H}`);
      const x2Str = String(W - R);
      for (let i = 0; i < gridlines.length; i++) gridlines[i].setAttribute("x2", x2Str);
      for (let i = 0; i < xTickEls.length; i++) xTickEls[i].remove();
      xTickEls = drawXTicks();
      for (let i = 0; i < xTickEls.length; i++) root.insertBefore(xTickEls[i], firstDot);
      for (let i = 0; i < circles.length; i++) circles[i].setAttribute("cx", String(sx(shown[i].x)));
    },
  };
}

/** A min and max with a margin of `by` of their range (or `flat` either side when they're equal). */
function pad([min, max]: [number, number], flat: number, by: number): [number, number] {
  if (min === max) return [min - flat, max + flat];
  const margin = (max - min) * by;
  return [min - margin, max + margin];
}

export const scatter: ViewDef = {
  id: "scatter",
  keys: [...DATA_KEYS, "x", "y", "item", "label", "unit", "decimals", "format", "labels", "values", "select", "detail", "empty"],
  span: 2,
  needsSource: true,
  validate(p: Panel) {
    const ys = seriesNames(p);
    return [...(p.x && ys.length ? [] : ["scatter needs x and y"]), ...(ys.length > 1 ? ["scatter takes one y"] : []), ...formatErrors(p)];
  },
  examples: [
    { panel: { view: "scatter", source: "cars", x: "weight", y: "mpg", item: "{name}: {mpg} mpg", unit: "mpg" } },
    { panel: { view: "scatter", source: "weights", x: "at", y: "weight", select: "day" } },
    { panel: { view: "scatter", source: "cars", x: "weight", y: "mpg", format: { weight: "0,0 lb", mpg: "0.0 mpg" }, labels: { weight: "Weight", mpg: "Efficiency" } } },
    { panel: { view: "scatter", source: "cars", x: "weight", y: "mpg", item: "{name} ({size})", values: { size: { 1: "small", 2: "large" } } } },
    { panel: { view: "scatter", source: "cars", x: "weight", y: "mpg", format: "dollars" }, errors: ['format "dollars" isn\'t a number pattern or one of date, time, datetime, relative, until, duration, bytes'] },
    { panel: { view: "scatter", source: "cars", x: "weight" }, errors: ["scatter needs x and y"] },
    { panel: { view: "scatter", source: "cars", x: "weight", y: ["mpg", "price"] }, errors: ["scatter takes one y"] },
    { panel: { view: "scatter", source: "cars", x: "weight", y: "mpg", group: "make" }, errors: ['"group" doesn\'t apply to scatter'] },
  ],
  mount(el, p, ctx, key): PanelHandle {
    let last: unknown;
    let width: number | undefined;
    let drawn: ScatterDrawn | undefined;
    const draw = () => {
      el.empty();
      heading(el, p, p.label);
      drawn = drawScatter(el, p, ctx, last, width ?? ctx.width(key));
    };
    return {
      update(data) { last = data; draw(); },
      resize(w) {
        width = w;
        if (drawn) drawn.resize(w);
        else draw();
      },
    };
  },
};
