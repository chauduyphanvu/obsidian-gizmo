import { document } from "./support/dom.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { checkPanel, type Panel } from "../src/spec.ts";
import { groupRows } from "../src/group.ts";
import { compilePipeline } from "../src/pipeline.ts";
import { bar, line, renderChart } from "../src/views/chart.ts";
import { pie, slicesOf } from "../src/views/pie.ts";
import type { PanelCtx, ViewDef } from "../src/views/registry.ts";

const ctx = { now: new Date(2026, 10, 18), width: () => 600 } as unknown as PanelCtx;

function draw(def: ViewDef, keys: Record<string, unknown>, data: unknown): HTMLElement {
  const { panel, errors } = checkPanel(keys, true);
  assert.deepEqual(errors, []);
  const el = document.createElement("div");
  def.mount(el, panel as Panel, ctx, "k").update(data);
  return el;
}

const text = (el: Element | null) => el?.textContent ?? "";

const hourly = { time: ["2026-11-18T00:00", "2026-11-18T01:00", "2026-11-18T02:00"], t: [4, 5, 6], feels: [2, 3, 3] };

test("one series is drawn in ink: its area, an end dot with its value beside it, and no legend", () => {
  const el = draw(line, { view: "line", source: "s", x: "time", y: "t" }, hourly);
  assert.equal(el.querySelectorAll("path.gz-line").length, 1);
  assert.equal(el.querySelector("path.gz-line")!.getAttribute("class"), "gz-line", "no palette class");
  assert.equal(el.querySelectorAll(".gz-area").length, 1);
  assert.equal(el.querySelector(".gz-legend"), null);
  // The last point is a dot with its value as a label to its right.
  const dot = el.querySelector("circle.gz-dot")!;
  const end = el.querySelector("text.gz-end-label")!;
  assert.equal(dot.getAttribute("r"), "4.5");
  assert.equal(end.textContent, "6");
  assert.ok(Number(end.getAttribute("x")) > Number(dot.getAttribute("cx")));
});

test("several series each get a palette colour and a legend entry holding its value at the point shown", () => {
  const el = draw(line, { view: "line", source: "s", x: "time", y: ["t", "feels"] }, hourly);
  const lines = [...el.querySelectorAll("path.gz-line")];
  assert.deepEqual(lines.map((l) => l.getAttribute("class")), ["gz-line gz-s1", "gz-line gz-s2"]);
  assert.equal(el.querySelectorAll(".gz-area").length, 0);
  assert.deepEqual([...el.querySelectorAll(".gz-legend-name")].map((e) => e.textContent), ["t", "feels"]);
  assert.deepEqual([...el.querySelectorAll(".gz-legend-value")].map((e) => e.textContent), ["6", "3"]);
  assert.equal(el.querySelector(".gz-readout"), null);
  // Both lines end in a dot of their colour; only the first series is written out at its end.
  assert.deepEqual([...el.querySelectorAll("circle.gz-dot")].map((c) => c.getAttribute("class")), ["gz-dot gz-s1", "gz-dot gz-s2"]);
  assert.deepEqual([...el.querySelectorAll("text.gz-end-label")].map((t) => t.textContent), ["6"]);
});

test("hovering a line puts a dot on each series at that x, with a crosshair; leaving takes them away", () => {
  const el = draw(line, { view: "line", source: "s", x: "time", y: ["t", "feels"] }, hourly);
  const svgEl = el.querySelector("svg")!;
  Object.assign(svgEl, { getBoundingClientRect: () => ({ left: 0, width: 600 }) });
  const shown = () => [...el.querySelectorAll(".gz-hover-dot, .gz-cursor")].map((e) => e.getAttribute("visibility"));
  assert.deepEqual(shown(), ["hidden", "hidden", "hidden"]);
  svgEl.dispatchEvent(Object.assign(new window.Event("pointermove", { bubbles: true }), { clientX: 52 }));
  assert.deepEqual([...el.querySelectorAll(".gz-legend-value")].map((e) => e.textContent), ["4", "2"]);
  assert.deepEqual(shown(), ["visible", "visible", "visible"]);
  const [dot] = el.querySelectorAll(".gz-hover-dot");
  assert.equal(Number(dot.getAttribute("cx")), Number(el.querySelector(".gz-cursor")!.getAttribute("x1")));
  svgEl.dispatchEvent(new window.Event("pointerleave"));
  assert.deepEqual(shown(), ["hidden", "hidden", "hidden"]);
  assert.deepEqual([...el.querySelectorAll(".gz-legend-value")].map((e) => e.textContent), ["6", "3"]);
});

test("a goal's label sits in a gutter right of the plot, clear of the line's own end label", () => {
  const goal = (def: ViewDef, y: string, target: number) => draw(def, { view: def.id, source: "s", x: "time", y, goal: target }, hourly);
  for (const [el, label] of [[goal(line, "t", 100), "Goal 100"], [goal(bar, "t", 100), "100 goal"]] as const) {
    const goalLabel = el.querySelector("text.gz-goal-label")!;
    assert.equal(goalLabel.textContent, label);
    // The goal line stops at the plot's edge and the label starts beyond it, right of every tick label.
    const edge = Number(el.querySelector("line.gz-goal")!.getAttribute("x2"));
    const ticks = [...el.querySelectorAll("text.gz-axis")].map((t) => Number(t.getAttribute("x")));
    assert.ok(Number(goalLabel.getAttribute("x")) > edge);
    assert.ok(Number(goalLabel.getAttribute("x")) > Math.max(...ticks));
    assert.ok(Number(el.querySelector("svg")!.getAttribute("viewBox")!.split(" ")[2]) - edge >= 64, "a gutter of 64 px at least");
  }
  // A line that ends on its goal writes both labels, one above the other.
  const flat = goal(line, "t", 6);
  const [end, target] = ["gz-end-label", "gz-goal-label"].map((c) => Number(flat.querySelector(`text.${c}`)!.getAttribute("y")));
  assert.ok(Math.abs(end - target) >= 14, `${end} ${target}`);
});

test("a bar chart of one series draws pencil bars; the current one is marked, and one past the goal", () => {
  const week = (x: string, y: number) => ({ x, y });
  const draws = (now: Date, goal?: number) => {
    const el = document.createElement("div");
    renderChart(el, [{ name: "spent", points: [week("2026-11-02", 120), week("2026-11-09", 80), week("2026-11-16", 60)] }], { kind: "bar", width: 600, per: "week", now, goal });
    return [...el.querySelectorAll("path.gz-bar")].map((b) => b.getAttribute("class"));
  };
  // Wednesday 18 November is in the week of Monday the 16th: the last bar is now; 120 is over a goal of 100.
  assert.deepEqual(draws(new Date(2026, 10, 18), 100), ["gz-bar is-over", "gz-bar", "gz-bar is-now"]);
  assert.deepEqual(draws(new Date(2026, 10, 18)), ["gz-bar", "gz-bar", "gz-bar is-now"]);
  // A week on, no bar holds the present; the last bar is just the last.
  assert.deepEqual(draws(new Date(2026, 10, 23, 12)), ["gz-bar", "gz-bar", "gz-bar"]);
  // The current bar can be over too: it carries both marks, and the stylesheet lets amber win.
  assert.deepEqual(draws(new Date(2026, 10, 18), 50), ["gz-bar is-over", "gz-bar is-over", "gz-bar is-now is-over"]);
  // Not a time axis: nothing is current.
  const cats = document.createElement("div");
  renderChart(cats, [{ name: "n", points: [{ x: "a", y: 1 }, { x: "b", y: 2 }] }], { kind: "bar", width: 600, now: new Date(2026, 10, 18) });
  assert.deepEqual([...cats.querySelectorAll("path.gz-bar")].map((b) => b.getAttribute("class")), ["gz-bar", "gz-bar"]);
});

test("a stack tells the composition of the bar shown, the last until a bar is hovered", () => {
  const weeks = [{ x: "2026-11-09", f: 30, r: 100 }, { x: "2026-11-16", f: 60, r: 150 }];
  const host = document.createElement("div");
  renderChart(host, [
    { name: "food", label: "Food", points: weeks.map((w) => ({ x: w.x, y: w.f })) },
    { name: "rent", label: "Rent", points: weeks.map((w) => ({ x: w.x, y: w.r })) },
  ], { kind: "bar", width: 600, per: "week", now: new Date(2026, 10, 18), stack: true, goal: 200 });
  const head = () => text(host.querySelector(".gz-stack-head"));
  const strip = () => [...host.querySelectorAll(".gz-strip span")].map((s) => [s.getAttribute("class"), (s as HTMLElement).style.flexGrow]);
  const values = () => [...host.querySelectorAll(".gz-legend-value")].map(text);
  const bars = [...host.querySelectorAll("path.gz-bar")];
  assert.equal(bars.length, 2, "one bar per week, not one per series");
  assert.deepEqual(bars.map((b) => b.getAttribute("class")), ["gz-bar", "gz-bar is-now is-over"]);
  assert.equal(head(), "Week of Nov 16210 of 200 · 10 over");
  assert.equal(text(host.querySelector(".gz-stack-over")), " · 10 over");
  assert.deepEqual(strip(), [["gz-s1", "60"], ["gz-s2", "150"]]);
  assert.deepEqual([...host.querySelectorAll(".gz-legend-name")].map(text), ["Food", "Rent"]);
  assert.deepEqual(values(), ["60", "150"]);

  bars[0].dispatchEvent(new window.Event("pointerover", { bubbles: true }));
  assert.equal(head(), "Week of Nov 9130 of 200", "under the goal: no over");
  assert.deepEqual(strip(), [["gz-s1", "30"], ["gz-s2", "100"]]);
  assert.deepEqual(values(), ["30", "100"]);
  assert.ok(bars[0].classList.contains("is-hover"));

  host.querySelector("svg")!.dispatchEvent(new window.Event("pointerleave"));
  assert.equal(head(), "Week of Nov 16210 of 200 · 10 over");
  assert.deepEqual(values(), ["60", "150"]);
  assert.ok(!bars[0].classList.contains("is-hover"));
});

test("bars for several series sit side by side; zero draws nothing", () => {
  const rows = [{ g: "a", x: 1, y: 2 }, { g: "b", x: 0, y: 3 }];
  const el = draw(bar, { view: "bar", source: "s", x: "g", y: ["x", "y"] }, rows);
  assert.equal(el.querySelectorAll("path.gz-bar").length, 3);
  const [a, b] = [...el.querySelectorAll("path.gz-bar.gz-s1, path.gz-bar.gz-s2")].slice(0, 2).map((p) => p.getAttribute("d")!);
  assert.notEqual(a.split("V")[0], b.split("V")[0]);
});

test("a chart with an agg set draws a series for each of its columns, by its label and in its field's format", () => {
  const readings = [{ what: "weight", value: 80.4 }, { what: "weight", value: 79.6 }, { what: "pulse", value: 62 }];
  const keys = { source: "s", group: "what", agg: { low: "min value", high: "max value" }, labels: { high: "Highest" }, format: { value: "0.0" } };
  const p = checkPanel({ view: "bar", ...keys }, true).panel as Panel;
  const el = draw(bar, { view: "bar", ...keys }, compilePipeline(p, ctx.now)(readings));
  assert.deepEqual([...el.querySelectorAll(".gz-legend-name")].map(text), ["low", "Highest"]);
  assert.equal(el.querySelectorAll("path.gz-bar").length, 4);
  assert.deepEqual([...el.querySelectorAll(".gz-sr-only tr")].map((tr) => [...tr.children].map(text)), [
    ["what", "low", "Highest"], ["pulse", "62.0", "62.0"], ["weight", "79.6", "80.4"],
  ]);
  const lines = draw(line, { view: "line", source: "s", group: "what", agg: { low: "min value", high: "max value" } }, compilePipeline(p, ctx.now)(readings));
  assert.equal(lines.querySelectorAll("path.gz-line").length, 2);
});

test("a pie shows six slices at most, folding the smallest into Other", () => {
  const rows = ["a", "b", "c", "d", "e", "f", "g", "h"].map((genre, i) => ({ genre, count: 10 - i }));
  const slices = slicesOf(rows, "genre", "count");
  assert.deepEqual(slices.map((s) => [s.name, s.value]), [["a", 10], ["b", 9], ["c", 8], ["d", 7], ["e", 6], ["Other", 12]]);
  assert.equal(slices.at(-1)!.colour, "gz-other");
  const el = draw(pie, { view: "pie", source: "s", group: "genre" }, rows);
  assert.equal(el.querySelectorAll("path.gz-slice").length, 6);
  assert.match(el.querySelector(".gz-pie-legend")!.textContent!, /Other12 · 23%/);
  assert.equal(el.querySelector(".gz-readout")!.textContent, "Total · 52");
});

test("pie colours follow names, not sizes; one slice is a full ring; nothing positive shows an empty note", () => {
  const before = slicesOf([{ n: "x", v: 1 }, { n: "y", v: 5 }], "n", "v");
  const after = slicesOf([{ n: "x", v: 9 }, { n: "y", v: 5 }], "n", "v");
  assert.deepEqual(before.map((s) => [s.name, s.colour]), [["y", "gz-s2"], ["x", "gz-s1"]]);
  assert.deepEqual(after.map((s) => [s.name, s.colour]), [["x", "gz-s1"], ["y", "gz-s2"]]);
  const one = draw(pie, { view: "pie", source: "s", x: "n", y: "v" }, [{ n: "only", v: 3 }, { n: "none", v: 0 }]);
  assert.equal(one.querySelectorAll("circle.gz-ring").length, 1);
  const empty = draw(pie, { view: "pie", source: "s", x: "n", y: "v" }, [{ n: "neg", v: -2 }]);
  assert.equal(empty.querySelector(".gz-empty")!.textContent, "Nothing to show yet.");
});

const SPENT = [
  { at: "2026-11-09T09:00", category: "food", amount: 30 },
  { at: "2026-11-10T09:00", category: "home", amount: 100 },
  { at: "2026-11-11T09:00", amount: 5 },
  { at: "2026-11-16T09:00", category: "gifts", amount: 20 },
  { at: "2026-11-16T10:00", category: "food", amount: 60 },
  { at: "2026-11-17T09:00", category: "home", amount: 150 },
  { at: "2026-11-17T10:00", category: "", amount: 4 },
];
const SPENT_FIELDS = { at: "datetime", category: ["food", "home", "fun"], amount: "number" };

/** A bar chart over rows as they come from a kind with these fields, through the panel's own grouping. */
function grouped(keys: Record<string, unknown>, rows: unknown[], schema: Record<string, string | string[]> = SPENT_FIELDS): HTMLElement {
  const { panel, errors } = checkPanel({ view: "bar", source: "s", ...keys }, true);
  assert.deepEqual(errors, []);
  const p = { ...panel, schema } as Panel;
  const el = document.createElement("div");
  bar.mount(el, p, ctx, "k").update(compilePipeline(p, ctx.now)(rows));
  return el;
}

test("a bar stacked by a field is split into every choice of the field in its order, then other values, then None", () => {
  const weekly = { group: "at", per: "week", y: "amount", agg: "sum", stack: "category", schema: SPENT_FIELDS } as const;
  assert.deepEqual(groupRows(SPENT, weekly, ctx.now), [
    { at: "2026-11-09", count: 3, amount: 135, "category.food": 30, "category.home": 100, "category.fun": 0, "category.gifts": 0, "category.(none)": 5 },
    { at: "2026-11-16", count: 4, amount: 234, "category.food": 60, "category.home": 150, "category.fun": 0, "category.gifts": 20, "category.(none)": 4 },
  ]);
  // Without y, each part is a count.
  assert.deepEqual(groupRows(SPENT, { ...weekly, y: undefined, agg: undefined }, ctx.now)[0], {
    at: "2026-11-09", count: 3, "category.food": 1, "category.home": 1, "category.fun": 0, "category.gifts": 0, "category.(none)": 1,
  });

  const el = grouped({ group: "at", per: "week", y: "amount", agg: "sum", stack: "category", goal: 200, format: "$0,0", values: { category: { food: "Food", home: "Home" } } }, SPENT);
  assert.equal(el.querySelectorAll("path.gz-bar").length, 2, "one bar per week");
  assert.deepEqual([...el.querySelectorAll(".gz-legend-name")].map(text), ["Food", "Home", "fun", "gifts", "None"]);
  assert.equal(text(el.querySelector(".gz-stack-head")), "Week of Nov 16$234 of $200 · $34 over");
  assert.deepEqual([...el.querySelectorAll(".gz-strip span")].map((s) => [s.getAttribute("class"), (s as HTMLElement).style.flexGrow]), [
    ["gz-s1", "60"], ["gz-s2", "150"], ["gz-s4", "20"], ["gz-s5", "4"],
  ]);
  assert.deepEqual([...el.querySelectorAll(".gz-legend-value")].map(text), ["$60", "$150", "$0", "$20", "$4"]);
});

test("a bar stacked by a field shows six parts at most: past five, the rest fold into Other", () => {
  const rows = ["a", "b", "c", "d", "e", "f", "g", "h"].map((tag, i) => ({ at: "2026-11-16T09:00", tag, n: i + 1 }));
  const keys = { group: "at", per: "week", y: "n", agg: "sum", stack: "tag" } as const;
  const [week] = groupRows(rows, { ...keys, schema: {} }, ctx.now);
  assert.deepEqual(week, { at: "2026-11-16", count: 8, n: 36, "tag.d": 4, "tag.e": 5, "tag.f": 6, "tag.g": 7, "tag.h": 8, "tag.(other)": 6 });
  const el = grouped(keys, rows, {});
  assert.deepEqual([...el.querySelectorAll(".gz-legend-name")].map(text), ["d", "e", "f", "g", "h", "Other"]);
  assert.deepEqual([...el.querySelectorAll(".gz-legend-value")].map(text), ["4", "5", "6", "7", "8", "6"]);
  assert.deepEqual([...el.querySelectorAll(".gz-strip span")].map((s) => s.getAttribute("class")), ["gz-s1", "gz-s2", "gz-s3", "gz-s4", "gz-s5", "gz-s6"]);
  // Numbers in the values sort as numbers.
  const sizes = ["10", "9", "100"].map((size) => ({ at: "2026-11-16T09:00", size, n: 1 }));
  assert.deepEqual([...grouped({ ...keys, y: "n", stack: "size" }, sizes, {}).querySelectorAll(".gz-legend-name")].map(text), ["9", "10", "100"]);
});

test("a bar stacked by a field keeps the other values that measure most when it folds, not the first by name; the choices keep their places", () => {
  const notes: [string, number][] = [["apple", 1], ["bread", 1], ["cafe", 1], ["deli", 1], ["eggs", 1], ["rent", 700], ["zoo", 90]];
  const rows = notes.map(([note, n]) => ({ at: "2026-11-16T09:00", note, n }));
  const keys = { group: "at", per: "week", y: "n", agg: "sum", stack: "note", schema: {} } as const;
  assert.deepEqual(groupRows(rows, keys, ctx.now), [{ at: "2026-11-16", count: 7, n: 795, "note.apple": 1, "note.bread": 1, "note.cafe": 1, "note.rent": 700, "note.zoo": 90, "note.(other)": 2 }]);
  // Without y, by how many rows each holds.
  const counted = ["a", "b", "c", "d", "e", "f", "z", "z", "z"].map((note) => ({ at: "2026-11-16T09:00", note }));
  assert.deepEqual(groupRows(counted, { ...keys, y: undefined, agg: undefined }, ctx.now), [{ at: "2026-11-16", count: 9, "note.a": 1, "note.b": 1, "note.c": 1, "note.d": 1, "note.z": 3, "note.(other)": 2 }]);
  // The choices rows hold come first, in their order; the room left goes to the biggest of the rest.
  const mixed = [["b", 1], ["a", 1], ["c", 1], ["d", 1], ["e", 1], ["f", 1], ["y", 50]].map(([tag, n]) => ({ at: "2026-11-16T09:00", tag, n }));
  assert.deepEqual(groupRows(mixed, { ...keys, stack: "tag", schema: { tag: ["b", "a"] } }, ctx.now), [{ at: "2026-11-16", count: 7, n: 56, "tag.b": 1, "tag.a": 1, "tag.c": 1, "tag.d": 1, "tag.y": 50, "tag.(other)": 2 }]);
});

test("a bar stacked by a field with more choices than colours drops the choices no row holds before it folds anything into Other", () => {
  const schema = { at: "datetime", tag: ["a", "b", "c", "d", "e", "f", "g", "h"], n: "number" };
  const keys = { group: "at", per: "week", y: "n", agg: "sum", stack: "tag", schema } as const;
  const two = ["a", "h", "h"].map((tag, i) => ({ at: "2026-11-16T09:00", tag, n: i + 1 }));
  assert.deepEqual(groupRows(two, keys, ctx.now), [{ at: "2026-11-16", count: 3, n: 6, "tag.a": 1, "tag.h": 5 }]);
  // Still more than the colours, in the choices' order: the last fold into Other.
  const seven = ["a", "b", "c", "d", "e", "f", "h"].map((tag, i) => ({ at: "2026-11-16T09:00", tag, n: i + 1 }));
  assert.deepEqual(groupRows(seven, keys, ctx.now), [{ at: "2026-11-16", count: 7, n: 28, "tag.a": 1, "tag.b": 2, "tag.c": 3, "tag.d": 4, "tag.e": 5, "tag.(other)": 13 }]);
  // Six choices and rows without a value fit once the choice no row holds is dropped.
  const six = { ...schema, tag: ["a", "b", "c", "d", "e", "f"] };
  const rows = ["a", "b", "c", "d", "e", ""].map((tag, i) => ({ at: "2026-11-16T09:00", tag, n: i + 1 }));
  assert.deepEqual([...grouped({ group: "at", per: "week", y: "n", agg: "sum", stack: "tag" }, rows, six).querySelectorAll(".gz-legend-name")].map(text), ["a", "b", "c", "d", "e", "None"]);
});
