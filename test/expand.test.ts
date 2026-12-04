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
