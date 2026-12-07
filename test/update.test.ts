import assert from "node:assert/strict";
import { test } from "node:test";
import type { NoteReader } from "../src/expand.ts";
import { updateLines, updatePlan } from "../src/update.ts";
import gallery from "../scripts/gallery-notes.ts";
import { parseYaml } from "./support/yaml.ts";

// A spike: what installing a newer copy of an app you already have would change, worked out from
// the two notes' keys. Nothing here writes.

const PATH = "Apps/Water.md";
const none: NoteReader = { resolve: () => undefined, frontmatter: () => undefined };
const plan = (installed: string, incoming: string) => updatePlan(installed, incoming, { path: PATH, parse: parseYaml, notes: none });

const WATER = `---
app: Count the glasses of water I drink each day
panels:
  - view: button
    label: Drank a glass
    save: water
  - view: progress
    title: Today
    source: water
    where: {at: today}
    max: 8
    unit: glasses
---
`;

test("a key changed in one panel is told for that panel only, which is paired with its old self by title", () => {
  const newer = WATER.replace("max: 8", "max: 10").replace("    unit: glasses\n", "    unit: glasses\n    label: of my goal\n");
  const p = plan(WATER, newer);
  assert.ok(!("error" in p));
  assert.deepEqual(p.panels, [{ panel: "Today", change: "changed", added: ["label"], removed: [], changed: ["max"] }]);
  assert.deepEqual(p.gained, []);
  assert.deepEqual(updateLines(p), ["“Today”: changes max; adds label"]);
});

test("a panel added is told as new; one paired by its place keeps what didn't change out of the plan", () => {
  const newer = WATER.replace(/---\n$/, "  - view: number\n    title: This week\n    source: water\n    where: {at: this week}\n---\n");
  const p = plan(WATER, newer);
  assert.ok(!("error" in p));
  assert.deepEqual(p.panels, [{ panel: "This week", change: "added", added: [], removed: [], changed: [] }]);
  assert.deepEqual(updateLines(p), ["Adds the panel “This week”"]);
  const fewer = plan(newer, WATER);
  assert.ok(!("error" in fewer));
  assert.deepEqual(updateLines(fewer), ["Takes out the panel “This week”"]);
});

test("a permission the newer copy asks for is told as gained, and one it no longer asks for as dropped", () => {
  const newer = WATER.replace(/---\n$/, "  - view: text\n    title: Tip\n    source: https://api.example.com/tip\n    text: \"{tip}\"\n---\n");
  const p = plan(WATER, newer);
  assert.ok(!("error" in p));
  assert.deepEqual(p.gained, ["net:api.example.com"]);
  assert.deepEqual(p.dropped, []);
  assert.deepEqual(updateLines(p), ["Adds the panel “Tip”", "Asks to allow: Fetch data from api.example.com"]);
  const back = plan(newer, WATER);
  assert.ok(!("error" in back));
  assert.deepEqual(back.dropped, ["net:api.example.com"]);
  assert.ok(updateLines(back).includes("No longer asks: Fetch data from api.example.com"));
});

test("the same note twice changes nothing; a note that isn't an app has no plan", () => {
  const same = plan(WATER, WATER);
  assert.ok(!("error" in same));
  assert.deepEqual(updateLines(same), []);
  assert.ok("error" in plan(WATER, "# just text\n"));
});

test("a gallery app that is a kit is compared through the kit each copy uses", () => {
  const kit = gallery.find((n) => n.path === "Components/Tracker kit.md")!;
  const practice = gallery.find((n) => n.path === "Apps/Practice.md")!;
  const kitAt = (text: string): NoteReader => ({
    resolve: (link) => (link === "Tracker kit" ? "Components/Tracker kit.md" : undefined),
    frontmatter: (path) => (path === "Components/Tracker kit.md" ? parseYaml(/^---\n([\s\S]*?)\n---/.exec(text)![1]) as Record<string, unknown> : undefined),
  });
  const newerKit = kit.text.replace("    limit: 10\n", "    limit: 20\n");
  const p = updatePlan(practice.text, practice.text, { path: "Practice.md", parse: parseYaml, notes: kitAt(kit.text), incomingNotes: kitAt(newerKit) });
  assert.ok(!("error" in p));
  assert.deepEqual(updateLines(p), ["“Entries”: changes limit"]);
});

test("a kind at another folder in each copy is the same kind: only what really differs is told, and no permission", () => {
  const SPEND = { kind: "spend", fields: { amount: "number", category: ["food", "fun"] } };
  const at = (path: string): NoteReader => ({ resolve: (link) => (link === "Spend" ? path : undefined), frontmatter: (p) => (p === path ? SPEND : undefined) });
  const BUDGET = `---
app: Budget
panels:
  - view: form
    title: Add
    save: "[[Spend]]"
  - view: number
    title: This month
    source: "[[Spend]]"
    field: amount
    agg: sum
    where: {at: this month}
    empty: Nothing spent yet
  - view: table
    title: Recent
    source: "[[Spend]]"
    empty: No rows yet
---
`;
  const yours = BUDGET.replace("Nothing spent yet", "No spending this month");
  const p = updatePlan(yours, BUDGET, { path: "Gizmo/Apps/Budget.md", parse: parseYaml, notes: at("Gizmo/Kinds/Spend.md"), incomingNotes: at("Kinds/Spend.md") });
  assert.ok(!("error" in p));
  assert.deepEqual(updateLines(p), ["“This month”: changes empty"]);
});
