import assert from "node:assert/strict";
import { test } from "node:test";
import { readSpec } from "../src/spec.ts";
import { permissionsOf } from "../src/permissions.ts";
import { compilePipeline, tracePipeline } from "../src/pipeline.ts";
import { whyWords } from "../src/views/common.ts";

const URL_A = "https://api.example.com/forecast?lat=1";

test("a panel naming a block takes its keys, then replaces them key by key", () => {
  const r = readSpec({
    app: "x",
    data: { forecast: { source: URL_A, pick: "current", limit: 5 } },
    panels: [
      { view: "number", source: "forecast", field: "t" },
      { view: "line", source: "forecast", pick: "hourly", x: "time", y: "t", limit: null },
    ],
  })!;
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.spec!.panels.map((ps) => ps.panel), [
    { view: "number", field: "t", pick: "current", limit: 5, source: URL_A },
    { view: "line", pick: "hourly", x: "time", y: "t", source: URL_A },
  ]);
});

test("a block named after a list reads that list; a block can read another block", () => {
  const r = readSpec({
    app: "x",
    data: {
      weights: { source: "weights", where: { at: "last 30 days" } },
      recent: { source: "weights", limit: 3 },
    },
    panels: [{ view: "number", source: "weights", field: "weight" }, { view: "list", source: "recent" }],
  })!;
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.spec!.panels[0].panel, { view: "number", field: "weight", where: { at: "last 30 days" }, source: "weights" });
  // "recent" runs on what "weights" gives: the list, narrowed to the last 30 days.
  assert.deepEqual(r.spec!.panels[1].panel, { view: "list", limit: 3, source: "weights", upstream: [{ where: { at: "last 30 days" } }] });
});

test("block problems name the block", () => {
  const r = readSpec({
    app: "x",
    data: {
      a: { source: URL_A, unit: "kg", colour: "red" },
      b: { pick: "x" },
      notes: { source: URL_A },
      c: { source: URL_A, limit: "five" },
    },
    panels: [{ view: "checklist", items: ["a"], source: "a" }],
  })!;
  assert.deepEqual(r.errors, [
    'data.a: "unit" belongs on the panel, not in data',
    'data.a: unknown key "colour"',
    "data.b needs a source",
    'data: "notes" can\'t be a name; source: notes already means notes in the vault',
    'data.c: "limit" has the wrong type (expected number)',
    'panel 1: "source" doesn\'t apply to checklist',
  ]);
});

test("a block key the view doesn't take is reported against the block", () => {
  const r = readSpec({
    app: "x",
    data: { doses: { source: "doses", where: { at: "today" } } },
    panels: [{ view: "progress", source: "doses", max: 2 }, { view: "timer", minutes: 5, source: "doses" }],
  })!;
  assert.deepEqual(r.errors, [
    'panel 2: "where" doesn\'t apply to timer (from data.doses)',
    'panel 2: "source" doesn\'t apply to timer',
  ]);
});

test("unused blocks ask for nothing", () => {
  const r = readSpec({
    app: "x",
    data: { used: { source: URL_A }, spare: { source: "https://other.example.org/v1" } },
    view: "number",
    source: "used",
  })!;
  assert.deepEqual(permissionsOf(r.spec!, "Apps/X.md"), ["net:api.example.com"]);
  assert.equal(r.spec!.panels[0].panel.source, URL_A);
});

const NOW = new Date(2026, 10, 18, 12, 0);

test("a panel's where adds to its block's where, the block's first; a key both give is the panel's", () => {
  const r = readSpec({
    app: "x",
    data: { doses: { source: "doses", where: { refill: "", at: "this year" } } },
    panels: [
      { view: "number", source: "doses", where: { at: "today" }, agg: "count" },
      { view: "number", source: "doses", where: { med: "A" }, agg: "count" },
    ],
  })!;
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.spec!.panels.map((ps) => ps.panel.where), [{ refill: "", at: "today" }, { refill: "", at: "this year", med: "A" }]);
  assert.deepEqual(Object.keys(r.spec!.panels[1].panel.where!), ["refill", "at", "med"]);
  // Why a panel shows nothing tells every condition it kept rows by.
  const p = r.spec!.panels[1].panel;
  const rows = [{ refill: "", med: "B", at: "2026-11-17T08:00" }];
  assert.deepEqual(whyWords(p, tracePipeline(p, NOW, rows), NOW).lost[0], "where {refill: , at: this year, med: A} kept 0 of 1 row");
});

test("a panel's where entry left empty removes the block's; where left empty removes the whole where", () => {
  const r = readSpec({
    app: "x",
    data: { doses: { source: "doses", where: { refill: "", at: "this year" } } },
    panels: [
      { view: "number", source: "doses", where: { refill: null, med: "A" }, agg: "count" },
      { view: "number", source: "doses", where: { refill: null, at: null }, agg: "count" },
      { view: "number", source: "doses", where: null, agg: "count" },
      { view: "number", source: "doses", where: { gone: null }, agg: "count" },
    ],
  })!;
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.spec!.panels.map((ps) => ps.panel.where), [{ at: "this year", med: "A" }, undefined, undefined, { refill: "", at: "this year" }]);
  // A panel naming no block has nothing to remove: an empty entry is a where it can't read, as before.
  const own = readSpec({ app: "x", panels: [{ view: "number", source: "doses", where: { refill: null }, agg: "count" }] })!;
  assert.deepEqual(own.errors, ['panel 1: "where" has the wrong type (expected where)']);
});

test("a where that isn't a map is not added to: the panel's replaces the block's, as any key does", () => {
  const r = readSpec({
    app: "x",
    data: { doses: { source: "doses", where: { refill: "" } } },
    panels: [{ view: "number", source: "doses", where: "today", agg: "count" }],
  })!;
  assert.deepEqual(r.errors, ['panel 1: "where" has the wrong type (expected where)']);
  const block = readSpec({
    app: "x",
    data: { doses: { source: "doses", where: "today" } },
    panels: [{ view: "number", source: "doses", where: { med: "A" }, agg: "count" }],
  })!;
  assert.deepEqual(block.errors, ['data.doses: "where" has the wrong type (expected where)']);
  assert.deepEqual(block.spec!.panels[0].panel.where, { med: "A" });
});

test("a panel's compute adds to its block's in the block's order: a formula the panel gives in its place, its own after", () => {
  const r = readSpec({
    app: "x",
    data: { spend: { source: "spend", compute: { a: "x * 2", b: "a + 1", c: "b * 10" } } },
    panels: [{ view: "table", source: "spend", compute: { a: "x * 3", d: "b * 2", c: null } }],
  })!;
  assert.deepEqual(r.errors, []);
  const p = r.spec!.panels[0].panel;
  assert.deepEqual(p.compute, { a: "x * 3", b: "a + 1", d: "b * 2" });
  assert.deepEqual(compilePipeline(p, NOW)([{ x: 1 }]), [{ x: 1, a: 3, b: 4, d: 8 }]);
});

test("a block holds labels, format, values, field and agg for the panels that name it: labels, values and a format map add entry by entry, the panel's win", () => {
  const r = readSpec({
    app: "x",
    data: {
      spend: {
        source: "spend", field: "amount", agg: "sum",
        labels: { at: "When", amount: "Amount", note: "Bill" }, format: { at: "date", amount: "$0,0.00" }, values: { category: { food: "Food", home: "Home" } },
      },
    },
    panels: [
      { view: "number", source: "spend" },
      { view: "table", source: "spend", labels: { note: "Item", at: null, memo: "Memo" }, format: { at: "relative" }, values: { category: { home: "House" }, who: { s: "Sam" } } },
      { view: "number", source: "spend", field: "fee", agg: "avg", format: "$0" },
      { view: "table", source: "spend", labels: null, format: "0.0", values: { category: null } },
    ],
  })!;
  assert.deepEqual(r.errors, []);
  const panels = r.spec!.panels.map((ps) => ps.panel);
  // A number takes no labels, and a table no field, nor an agg without a group: each leaves what it doesn't take.
  assert.deepEqual(panels[0], {
    view: "number", source: "spend", field: "amount", agg: "sum", format: { at: "date", amount: "$0,0.00" }, values: { category: { food: "Food", home: "Home" } },
  });
  assert.deepEqual(panels[1], {
    view: "table", source: "spend",
    labels: { amount: "Amount", note: "Item", memo: "Memo" }, format: { at: "relative", amount: "$0,0.00" }, values: { category: { home: "House" }, who: { s: "Sam" } },
  });
  assert.deepEqual(Object.keys(panels[1].labels!), ["amount", "note", "memo"], "the block's entries first");
  // A format that is text replaces the block's; an empty key removes the block's whole map.
  assert.deepEqual([panels[2].field, panels[2].agg, panels[2].format], ["fee", "avg", "$0"]);
  assert.deepEqual([panels[3].labels, panels[3].format, panels[3].values], [undefined, "0.0", undefined]);
  // A block's format that is text is replaced by a panel's map, as any key is.
  const text = readSpec({ app: "x", data: { s: { source: "s", format: "$0,0" } }, panels: [{ view: "table", source: "s", format: { at: "date" } }, { view: "number", source: "s", agg: "count" }] })!;
  assert.deepEqual(text.spec!.panels.map((ps) => ps.panel.format), [{ at: "date" }, "$0,0"]);
});

test("a block's labels, format, values, field and agg are left by a view that doesn't take them, with no error; any other key still tells", () => {
  const r = readSpec({
    app: "x",
    data: { doses: { source: "doses", where: { at: "today" }, labels: { med: "Medication" }, format: { at: "time" }, values: { med: { a: "A" } }, field: "n", agg: "sum" } },
    panels: [
      { view: "countdown", to: "2027-01-01" },
      { view: "board", source: "doses", group: "med" },
      { view: "timer", minutes: 5, source: "doses" },
      { view: "table", source: "doses" },
      { view: "bar", source: "doses", group: "med", y: "n" },
    ],
  })!;
  assert.deepEqual(r.errors, [
    'panel 3: "where" doesn\'t apply to timer (from data.doses)',
    'panel 3: "source" doesn\'t apply to timer',
  ]);
  const [, board, , table, bar] = r.spec!.panels.map((ps) => ps.panel);
  const shown = { labels: { med: "Medication" }, format: { at: "time" }, values: { med: { a: "A" } } };
  assert.deepEqual(board, { view: "board", source: "doses", group: "med", where: { at: "today" }, format: shown.format, values: shown.values });
  // Only a number or a progress totals rows with no group; a table or a chart takes the agg once it groups.
  assert.deepEqual(table, { view: "table", source: "doses", where: { at: "today" }, ...shown });
  assert.deepEqual(bar, { view: "bar", source: "doses", group: "med", y: "n", where: { at: "today" }, ...shown, agg: "sum" });
});

test("in a chain, labels, formats and values come down from the blocks above, the nearer block's entries winning; a field and an agg are the named block's", () => {
  const r = readSpec({
    app: "x",
    data: {
      trades: { source: "trades", labels: { symbol: "Symbol", at: "When" }, format: { at: "date", price: "$0,0.00" }, field: "price", agg: "avg" },
      held: { source: "trades", group: "symbol", labels: { at: "Last bought" }, format: "$0,0" },
      big: { source: "held", limit: 5, agg: "count" },
    },
    panels: [
      { view: "table", source: "big" },
      { view: "number", source: "big" },
      { view: "bar", source: "held", y: "count" },
    ],
  })!;
  assert.deepEqual(r.errors, []);
  const [table, number, bar] = r.spec!.panels.map((ps) => ps.panel);
  // None of them is a stage of the chain.
  assert.deepEqual(table, { view: "table", source: "trades", limit: 5, labels: { symbol: "Symbol", at: "Last bought" }, format: "$0,0", upstream: [{ group: "symbol" }] });
  assert.deepEqual([number.field, number.agg, number.format], [undefined, "count", "$0,0"]);
  assert.deepEqual([bar.group, bar.agg], ["symbol", undefined]);
});

test("a block named beside use brings its labels and the others to the component's panels that take them; one none takes is told only when typed there", () => {
  const components: Record<string, Record<string, unknown>> = {
    "Components/Rows.md": { component: "Rows", panels: [{ view: "number", source: "rows", field: "n" }, { view: "list", source: "rows" }] },
    "Components/List.md": { component: "List", panels: [{ view: "list", source: "rows" }] },
  };
  const notes = { resolve: (link: string) => `Components/${link}.md`, frontmatter: (path: string) => components[path] };
  const r = readSpec({
    app: "x",
    data: { spend: { source: "spend", labels: { amount: "Amount" }, field: "amount", agg: "sum" } },
    panels: [{ use: "[[Rows]]", source: "spend" }, { use: "[[List]]", source: "spend" }, { use: "[[List]]", source: "spend", agg: "sum" }],
  }, { notes, path: "Apps/X.md" })!;
  assert.deepEqual(r.errors, ['panel 3: "agg" doesn\'t apply to any panel of [[List]]']);
  const [number, list, other] = r.spec!.panels.map((ps) => ps.panel);
  assert.deepEqual([number.field, number.agg, number.labels], ["amount", "sum", undefined]);
  assert.deepEqual([list.labels, list.field, other.labels], [{ amount: "Amount" }, undefined, { amount: "Amount" }]);
});

test("a block's labels, format and values are checked against the fields its rows hold, when they are known: a kind's, its fields, what it computes", () => {
  const notes = {
    resolve: (link: string) => (link === "Spend" ? "Kinds/Spend.md" : undefined),
    frontmatter: (path: string) => (path === "Kinds/Spend.md" ? { kind: "spend", fields: { amount: "USD", category: ["food", "home"], note: "text" } } : undefined),
  };
  const r = readSpec({
    app: "x",
    data: {
      spend: { source: "[[Spend]]", compute: { cash: "amount * 2" }, labels: { amout: "Amount", cash: "Cash", at: "When", line: "Line", amount_as: "Paid as", "settled.amount": "Paid" }, format: { categry: "0" } },
      month: { source: "spend", group: "category", labels: { count: "Bills", category: "Category", colour: "Colour" }, values: { note: { a: "A" }, caetgory: { food: "Food" } } },
      log: { source: "log", fields: { weight: "number" }, labels: { wieght: "Weight" } },
      web: { source: URL_A, labels: { anything: "Goes" } },
      shelf: { source: "notes", from: "Books", labels: { anything: "Goes" } },
      picked: { source: "[[Spend]]", pick: "items", labels: { anything: "Goes" } },
    },
    panels: [{ view: "table", source: "spend" }],
  }, { notes, path: "Apps/X.md" })!;
  assert.deepEqual(r.errors, [
    'data.spend: labels: "amout" isn\'t a field of its rows (did you mean amount?)',
    'data.spend: format: "categry" isn\'t a field of its rows (did you mean category?)',
    'data.month: labels: "colour" isn\'t a field of its rows',
    'data.month: values: "caetgory" isn\'t a field of its rows (did you mean category?)',
    'data.log: labels: "wieght" isn\'t a field of its rows (did you mean weight?)',
  ]);
  // What a block can't name is still kept for the panels that read it.
  assert.deepEqual(r.spec!.panels[0].panel.labels, { amout: "Amount", cash: "Cash", at: "When", line: "Line", amount_as: "Paid as", "settled.amount": "Paid" });
});

test("a grouped block's labels may name the columns of its agg set, its group and the before and change a compare on it adds", () => {
  const r = readSpec({
    app: "x",
    data: {
      spend: {
        source: "spending", fields: { amount: "number", category: "text", at: "date" }, group: "category",
        agg: { average: "avg amount", most: "max amount" }, labels: { average: "Average", most: "Most", category: "Category", avrage: "Typo" },
      },
      week: { source: "spending", fields: { amount: "number", category: "text", at: "date" }, group: "category", labels: { before: "Last week", change: "Change" } },
    },
    panels: [{ view: "table", source: "spend" }, { view: "table", source: "week", compare: "previous", where: { at: "this week" } }],
  })!;
  assert.deepEqual(r.errors, ['data.spend: labels: "avrage" isn\'t a field of its rows (did you mean average?)']);
});

test("a typo of a block key says which key was meant, labels among them", () => {
  const r = readSpec({ app: "x", data: { d: { source: "d", lables: { a: "A" }, unit: "kg" } }, panels: [{ view: "table", source: "d" }] })!;
  assert.deepEqual(r.errors, ['data.d: unknown key "lables" (did you mean labels?)', 'data.d: "unit" belongs on the panel, not in data']);
});

test("in a chain, the panel adds to the where of the block it names; the blocks above stay stages of their own", () => {
  const r = readSpec({
    app: "x",
    data: {
      readings: { source: "readings", where: { ok: true } },
      weight: { source: "readings", where: { what: "weight" }, sort: "at" },
    },
    panels: [{ view: "number", source: "weight", where: { at: "last 30 days" }, field: "value", agg: "avg" }],
  })!;
  assert.deepEqual(r.errors, []);
  const p = r.spec!.panels[0].panel;
  assert.deepEqual(p.where, { what: "weight", at: "last 30 days" });
  assert.deepEqual(p.upstream, [{ where: { ok: true } }]);
});

test("a grouped block's agg set still totals its groups when another block reads it", () => {
  const r = readSpec({
    app: "x",
    data: {
      bycat: { source: "spending", fields: { amount: "number", category: "text" }, group: "category", agg: { total: "sum amount" }, labels: { total: "Total" } },
      top: { source: "bycat", sort: "-total", limit: 3 },
    },
    panels: [{ view: "table", source: "top", columns: ["category", "total"] }],
  })!;
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.spec!.panels[0].panel.upstream, [{ group: "category", agg: { total: "sum amount" } }]);
  const rows = compilePipeline(r.spec!.panels[0].panel, new Date("2026-12-06T12:00"))([
    { category: "food", amount: 5 }, { category: "food", amount: 7 }, { category: "rent", amount: 700 },
  ]) as Record<string, unknown>[];
  assert.deepEqual(rows.map((row) => [row.category, row.total]), [["rent", 700], ["food", 12]]);
});
