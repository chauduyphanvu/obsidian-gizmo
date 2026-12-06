import { compilePath, rowsOf, toNumber, type Row } from "../data.ts";
import { stampParts } from "../time.ts";
import { display, formatErrors, localeDate } from "../format.ts";
import type { Panel } from "../spec.ts";
import { svg } from "./chart.ts";
import { groupedTotals, heading, picks, roving, selectable, seriesNames } from "./common.ts";
import { DATA_KEYS } from "../keys.ts";
import type { PanelCtx, PanelHandle, ViewDef } from "./registry.ts";

const CAL_WD_SHORT: Intl.DateTimeFormatOptions = { weekday: "short" };
const CAL_MON_SHORT: Intl.DateTimeFormatOptions = { month: "short" };
const CAL_DAY_NAME: Intl.DateTimeFormatOptions = { weekday: "short", month: "short", day: "numeric" };
const CAL_MON_YEAR: Intl.DateTimeFormatOptions = { month: "long", year: "numeric" };
const NS = "http://www.w3.org/2000/svg";

/** Shades a day can have besides none; the classes are gz-step-1 to gz-step-5. */
const SHADES = 5;
/** Year heatmap: gap between cells, smallest cell (narrower panels scroll), room for month names. */
const GAP = 3, MIN_CELL = 8, TOP = 18;
const KEYS = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -1, ArrowDown: 1 } as const;

/**
 * A shade from 1 to 5 for each distinct non-zero value: where it sits among all the non-zero
 * values (ties counted halfway), so the scale follows how the days are spread, not the largest day.
 */
export function shadeSteps(values: number[]): Map<number, number> {
  const sorted = values.filter((v) => v !== 0).sort((a, b) => a - b);
  const steps = new Map<number, number>();
  for (let i = 0; i < sorted.length;) {
    let j = i;
    while (j < sorted.length && sorted[j] === sorted[i]) j++;
    steps.set(sorted[i], Math.min(SHADES, 1 + Math.floor((SHADES * (i + j)) / (2 * sorted.length))));
    i = j;
  }
  return steps;
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function formatDateYmd(y: number, m0: number, d: number): string {
  return `${y}-${pad2(m0 + 1)}-${pad2(d)}`;
}

const dayKey = (y: number, m: number, d: number) => {
  const dt = new Date(y, m, d);
  return formatDateYmd(dt.getFullYear(), dt.getMonth(), dt.getDate());
};

/** The date `n` days from a YYYY-MM-DD one. */
function shiftDay(date: string, n: number): string {
  const [y, m, d] = date.split("-").map(Number);
  return dayKey(y, m - 1, d + n);
}

interface DayEntry {
  row: Row;
  value: number | undefined;
  shown: string;
  step: number;
  label: string;
}

/** What the panel's days show: each day's row, its value (count, or the one y), and its shade. */
interface Days {
  entry(date: string): DayEntry;
  /** What the day came to, for the line under the heatmap: "2 entries", "$40 spent", or "no data". */
  tally(date: string): string;
}

function daysOf(p: Panel, data: unknown, now: Date): Days {
  const y = seriesNames(p)[0];
  const field = y ?? "count";
  const getGroup = compilePath(p.group);
  const getVal = compilePath(field);
  const byDay = new Map<string, { row: Row; value: number | undefined }>();
  const nums: number[] = [];
  for (const r of rowsOf(data)) {
    const key = String(getGroup(r));
    const v = toNumber(getVal(r));
    byDay.set(key, { row: r, value: v });
  }
  for (const e of byDay.values()) if (e.value !== undefined) nums.push(e.value);
  const steps = shadeSteps(nums);
  const emptyVal: number | undefined = !y || p.agg === "sum" ? 0 : undefined;
  const emptyShown = emptyVal === undefined ? "" : display(p, field, emptyVal, now);
  const resolved = new Map<string, DayEntry>();
  for (const [date, item] of byDay) {
    const shown = item.value === undefined ? "" : display(p, field, item.value, now);
    resolved.set(date, {
      row: item.row,
      value: item.value,
      shown,
      step: steps.get(item.value ?? 0) ?? 0,
      label: `${date}: ${item.value === undefined ? "no data" : shown}`,
    });
  }
  const entry = (date: string): DayEntry => {
    const hit = resolved.get(date);
    if (hit) return hit;
    return {
      row: { [p.group!]: date, count: 0, ...(y ? { [y]: p.agg === "sum" ? 0 : null } : {}) },
      value: emptyVal,
      shown: emptyShown,
      step: 0,
      label: `${date}: ${emptyVal === undefined ? "no data" : emptyShown}`,
    };
  };
  return {
    entry,
    tally(date) {
      const e = entry(date);
      if (e.value === undefined) return "no data";
      const noun = p.label ?? (y ? undefined : e.value === 1 ? "entry" : "entries");
      return noun ? `${e.shown} ${noun}` : e.shown;
    },
  };
}

/**
 * Makes the days one Tab stop and moves focus between them with the arrow keys; `across` is how many
 * days a step to the right or left is. Home and End go to the first and last day shown.
 */
function arrowKeys(root: Element, across: number, down: number): void {
  roving(root);
  root.addEventListener("keydown", (e) => {
    const key = (e as KeyboardEvent).key as keyof typeof KEYS;
    const from = (e.target as Element).closest?.("[data-date]")?.getAttribute("data-date");
    if (!from || !(key in KEYS)) return;
    const horizontal = key === "ArrowLeft" || key === "ArrowRight";
    const next = root.querySelector<HTMLElement>(`[data-date="${shiftDay(from, KEYS[key] * (horizontal ? across : down))}"]`);
    if (!next) return;
    e.preventDefault();
    next.focus();
  });
}

/** A date as "Fri Nov 20". */
function dayName(date: string): string {
  const [y, m, d] = date.split("-").map(Number);
  return localeDate(new Date(y, m - 1, d), "cal:dn", CAL_DAY_NAME).replace(",", "");
}

/** A day's own look and what it picks: its tooltip text, its shade, today's outline, and its row for `select` or the side sheet. */
function markDay(el: Element, p: Panel, ctx: PanelCtx, info: DayEntry, date: string, today: string, canPick: boolean): void {
  el.setAttribute("data-date", date);
  if (info.step) el.classList.add(`gz-step-${info.step}`);
  if (date === today) el.classList.add("gz-today");
  if (canPick) {
    selectable(el, p, ctx, info.row, info.label);
  } else {
    el.setAttribute("role", "img");
    el.setAttribute("aria-label", info.label);
  }
}

function drawMonth(el: HTMLElement, p: Panel, ctx: PanelCtx, days: Days, year: number, month: number): void {
  const grid = el.createDiv({ cls: "gz-cal-grid" });
  arrowKeys(grid, 1, 7);
  const canPick = picks(p, ctx);
  // 5 January 2026 is a Monday.
  for (let i = 0; i < 7; i++) grid.createDiv({ cls: "gz-cal-dow", text: localeDate(new Date(2026, 0, 5 + i), "cal:wds", CAL_WD_SHORT) });
  const lead = (new Date(year, month, 1).getDay() + 6) % 7;
  for (let i = 0; i < lead; i++) grid.createDiv({ cls: "gz-cal-blank" });
  const today = stampParts(ctx.now).date;
  for (let d = 1, last = new Date(year, month + 1, 0).getDate(); d <= last; d++) {
    const date = formatDateYmd(year, month, d);
    const info = days.entry(date);
    const cell = grid.createDiv({ cls: "gz-cal-day", attr: { title: info.label } });
    cell.createSpan({ cls: "gz-cal-num", text: String(d) });
    if (info.value) cell.createSpan({ cls: "gz-cal-val", text: info.shown });
    markDay(cell, p, ctx, info, date, today, canPick);
  }
}

interface YearGeometry {
  resize(width: number): void;
}

function drawYear(el: HTMLElement, p: Panel, ctx: PanelCtx, days: Days, year: number, width: number): YearGeometry {
  // Weeks run Monday to Sunday down each column; the first column holds 1 January.
  const first = new Date(year, 0, 1);
  const offset = (first.getDay() + 6) % 7;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const totalDays = leap ? 366 : 365;
  const monthDays = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  const cells = new Array<{ date: string; col: number; row: number; month?: string }>(totalDays);
  let n = 0;
  for (let m = 0; m < 12; m++) {
    const dim = monthDays[m];
    const monLabel = localeDate(new Date(year, m, 1), "cal:ms", CAL_MON_SHORT);
    for (let d = 1; d <= dim; d++) {
      const idx = n + offset;
      cells[n] = {
        date: formatDateYmd(year, m, d),
        col: (idx / 7) | 0,
        row: idx % 7,
        month: d === 1 ? monLabel : undefined,
      };
      n++;
    }
  }
  const weeks = cells[cells.length - 1].col + 1;
  const sizeOf = (w: number) => Math.max(MIN_CELL, Math.floor((w - (weeks - 1) * GAP) / weeks));
  let size = sizeOf(width);
  const at = (i: number) => i * (size + GAP);
  const doc = el.ownerDocument;
  const scroller = el.createDiv({ cls: "gz-cal-scroll" });
  const root = svg("svg", {
    width: at(weeks) - GAP, height: TOP + at(7) - GAP, class: "gz-cal-year", role: "group", "aria-label": String(year),
  }, scroller);
  // Up and down are days here, left and right whole weeks. The keys and the focus are listened for
  // around the heatmap: Chromium puts an SVG element that listens for the focus in the Tab order.
  arrowKeys(scroller, 7, 1);
  const today = stampParts(ctx.now).date;
  const canPick = picks(p, ctx);
  const monthEls: { el: SVGElement; col: number }[] = [];
  const rectEls = new Array<{ el: SVGElement; col: number; row: number }>(cells.length);
  let todayCol = -1;
  for (let i = 0; i < cells.length; i++) {
    const c = cells[i];
    if (c.date === today) todayCol = c.col;
    if (c.month) {
      const t = doc.createElementNS(NS, "text");
      t.setAttribute("x", String(at(c.col)));
      t.setAttribute("y", String(TOP - 7));
      t.setAttribute("class", "gz-heat-month");
      t.textContent = c.month;
      root.appendChild(t);
      monthEls.push({ el: t, col: c.col });
    }
    const info = days.entry(c.date);
    const rect = doc.createElementNS(NS, "rect");
    rect.setAttribute("x", String(at(c.col)));
    rect.setAttribute("y", String(TOP + at(c.row)));
    rect.setAttribute("width", String(size));
    rect.setAttribute("height", String(size));
    rect.setAttribute("rx", "2");
    rect.setAttribute("class", "gz-cal-day");
    const title = doc.createElementNS(NS, "title");
    title.textContent = info.label;
    rect.appendChild(title);
    root.appendChild(rect);
    markDay(rect, p, ctx, info, c.date, today, canPick);
    if (c.date > today && !info.step) rect.classList.add("gz-future");
    rectEls[i] = { el: rect, col: c.col, row: c.row };
  }
  const show = drawCaption(el, p, days, today);
  const dayOf = (e: Event) => (e.target as Element).closest?.("[data-date]")?.getAttribute("data-date");
  for (const [type, on] of [["mouseover", root], ["focusin", scroller]] as const) on.addEventListener(type, (e) => { const date = dayOf(e); if (date) show(date); });
  for (const [type, on] of [["mouseleave", root], ["focusout", scroller]] as const) on.addEventListener(type, () => show(today));
  // Too narrow for the whole year (a phone), it opens scrolled to show today rather than January.
  if (todayCol >= 0) scroller.scrollLeft = Math.max(0, at(todayCol + 1) + 4 * (size + GAP) - width);
  return {
    resize(nextWidth: number) {
      const nextSize = sizeOf(nextWidth);
      if (nextSize !== size) {
        size = nextSize;
        root.setAttribute("width", String(at(weeks) - GAP));
        root.setAttribute("height", String(TOP + at(7) - GAP));
        const sizeStr = String(size);
        for (let i = 0; i < monthEls.length; i++) monthEls[i].el.setAttribute("x", String(at(monthEls[i].col)));
        for (let i = 0; i < rectEls.length; i++) {
          const r = rectEls[i];
          r.el.setAttribute("x", String(at(r.col)));
          r.el.setAttribute("y", String(TOP + at(r.row)));
          r.el.setAttribute("width", sizeStr);
          r.el.setAttribute("height", sizeStr);
        }
      }
      if (todayCol >= 0) scroller.scrollLeft = Math.max(0, at(todayCol + 1) + 4 * (size + GAP) - nextWidth);
    },
  };
}

/** Under the heatmap: the day pointed at (else today) and what it came to, then what the shades mean. Returns what shows a day there. */
function drawCaption(el: HTMLElement, p: Panel, days: Days, today: string): (date: string) => void {
  const cap = el.createDiv({ cls: "gz-heat-cap" });
  const at = cap.createSpan({ cls: "gz-heat-at" });
  const dayEl = at.createEl("b");
  const tallyEl = at.createSpan();
  let lastDate = "";
  const show = (date: string) => {
    if (date === lastDate) return;
    lastDate = date;
    dayEl.textContent = dayName(date);
    tallyEl.textContent = ` · ${days.tally(date)}`;
  };
  show(today);
  const key = cap.createSpan({ cls: "gz-heat-key" });
  const counts = seriesNames(p)[0] === undefined;
  for (const [step, text] of [[0, "none"], [2, counts ? "1" : "less"], [5, counts ? "2+" : "more"]] as const) {
    key.createEl("i", { cls: step ? `gz-heat-swatch gz-step-${step}` : "gz-heat-swatch", attr: { "aria-hidden": "true" } });
    key.createSpan({ text });
  }
  return show;
}

type Nav = "prev" | "next" | "today";

export const calendar: ViewDef = {
  id: "calendar",
  keys: [...DATA_KEYS, "group", "per", "y", "agg", "of", "label", "layout", "format", "values", "select", "detail"],
  span: 4,
  needsSource: true,
  // Days are the only period, so the pipeline groups per day whatever was typed.
  pipeline: { per: "day" },
  validate(p: Panel) {
    const ys = seriesNames(p);
    return [
      ...(p.group ? [] : ["calendar needs group (a date field)"]),
      ...(p.per && p.per !== "day" ? ["calendar counts per day; leave out per"] : []),
      ...(p.layout && p.layout !== "year" ? ["layout must be year"] : []),
      ...(ys.length > 1 ? ["calendar takes one y"] : []),
      ...groupedTotals(p, ys, "y"),
      ...formatErrors(p),
    ];
  },
  examples: [
    { panel: { view: "calendar", source: "stretches", group: "at" } },
    { panel: { view: "calendar", source: "spending", group: "at", y: "amount", agg: "sum", where: { at: "this year" } } },
    { panel: { view: "calendar", source: "stretches", group: "at", layout: "year", select: "day" } },
    { panel: { view: "calendar", source: "spending", group: "at", y: "amount", agg: "sum", format: "$0,0" } },
    { panel: { view: "calendar", source: "moods", group: "at", y: "mood", agg: "last", values: { mood: { 1: "low", 5: "high" } } } },
    { panel: { view: "calendar", source: "spending", group: "at", y: "amount", agg: "sum", format: "dollars" }, errors: ['format "dollars" isn\'t a number pattern or one of date, time, datetime, relative, until, duration, bytes'] },
    { panel: { view: "calendar", source: "stretches" }, errors: ["calendar needs group (a date field)"] },
    { panel: { view: "calendar", source: "stretches", group: "at", per: "week" }, errors: ["calendar counts per day; leave out per"] },
    { panel: { view: "calendar", source: "stretches", group: "at", layout: "month" }, errors: ["layout must be year"] },
    { panel: { view: "calendar", source: "spending", group: "at", y: ["amount", "tip"], agg: "sum" }, errors: ["calendar takes one y"] },
  ],
  mount(el, p, ctx, key): PanelHandle {
    let last: unknown;
    let width: number | undefined;
    let cachedDays: Days | undefined;
    let yearGeom: YearGeometry | undefined;
    // The month (or year) shown lives here, not in the page, so a data reload keeps it.
    let [year, month] = [ctx.now.getFullYear(), ctx.now.getMonth()];
    const yearly = p.layout === "year";
    const unit = yearly ? "year" : "month";
    const move = (n: number) => {
      const d = yearly ? new Date(year + n, 0, 1) : new Date(year, month + n, 1);
      [year, month] = [d.getFullYear(), d.getMonth()];
    };
    // `focus` names the header button to keep the focus on, since drawing again replaces them all.
    const draw = (focus?: Nav) => {
      el.empty();
      heading(el, p, p.label);
      const head = el.createDiv({ cls: "gz-cal-head" });
      const button = (nav: Nav, text: string, go: () => void, label?: string) => {
        const b = head.createEl("button", { cls: `gz-small gz-cal-${nav}`, text });
        if (label) b.setAttr("aria-label", label);
        b.addEventListener("click", () => { go(); draw(nav); });
        if (nav === focus) b.focus();
      };
      button("prev", "‹", () => move(-1), `Previous ${unit}`);
      head.createSpan({ cls: "gz-cal-title", text: yearly ? String(year) : localeDate(new Date(year, month, 1), "cal:my", CAL_MON_YEAR) });
      button("next", "›", () => move(1), `Next ${unit}`);
      button("today", "Today", () => { [year, month] = [ctx.now.getFullYear(), ctx.now.getMonth()]; });
      const days = (cachedDays ??= daysOf(p, last, ctx.now));
      if (yearly) yearGeom = drawYear(el, p, ctx, days, year, width ?? ctx.width(key));
      else { yearGeom = undefined; drawMonth(el, p, ctx, days, year, month); }
    };
    return {
      update(data) { last = data; cachedDays = undefined; draw(); },
      resize(w) {
        width = w;
        if (!yearly) return;
        if (yearGeom) yearGeom.resize(w);
        else draw();
      },
    };
  },
};
