import { document } from "./support/dom.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { AppController } from "../src/app.ts";
import { buildMap } from "../src/map.ts";
import { sidebarModel } from "../src/sidebar.ts";
import { fakeBackground, fakeEnv } from "./support/fakes.ts";

// Who breaks when a kind or a component changes: the apps that read it are read again, and a problem
// the edit gave them is said on the kind's or component's own note, with the way to it.

const settle = async (n = 6) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 10)); };
const text = (el: Element | null | undefined) => el?.textContent ?? "";

const SPEND = { kind: "spend", fields: { amount: "text", memo: "text" } };
const BUDGET = { app: "Budget", panels: [{ view: "button", label: "Coffee", save: "[[Spend]]", row: { amount: "lots" } }, { view: "number", source: "[[Spend]]", agg: "count" }] };
const TICKER = { component: "Ticker", params: { sym: "x" }, panels: [{ view: "text", text: "$sym" }] };
const TRIP = { app: "Trip", panels: [{ use: "[[Ticker]]", with: { sym: "y" } }] };
const NUMBER_PROBLEM = 'panel 1: row.amount: amount is a number field, and "lots" isn\'t a number';

function vault() {
  return fakeBackground({
    "Kinds/Spend.md": { fm: SPEND },
    "Apps/Budget.md": { fm: BUDGET },
    // Already broken before any edit: an input no panel uses.
    "Apps/Old.md": { fm: { app: "Old", inputs: { q: "text" }, panels: [{ view: "number", source: "[[Spend]]", agg: "count" }] } },
    "Components/Ticker.md": { fm: TICKER },
    "Apps/Trip.md": { fm: TRIP },
  });
}

test("an edit of a kind that gives an app a problem it didn't have names that app and problem on the kind; problems from before aren't named", async () => {
  const t = vault();
  await t.bg.start();
  await settle();
  assert.deepEqual(t.bg.breaksOf("Kinds/Spend.md"), []);

  t.f.files.get("Kinds/Spend.md")!.fm = { kind: "spend", fields: { amount: "number", memo: "text" } };
  t.changed("Kinds/Spend.md");
  await settle();
  assert.deepEqual(t.bg.breaksOf("Kinds/Spend.md"), [{ path: "Apps/Budget.md", name: "Budget", problems: [NUMBER_PROBLEM] }]);
  assert.deepEqual(t.bg.breaksOf("Components/Ticker.md"), [], "only the note that was edited");

  // Edited again, the problem it gave still stands; once the app's own keys fix it, it goes.
  t.f.files.get("Kinds/Spend.md")!.fm = { kind: "spend", fields: { amount: "number", memo: "text", note: "text" } };
  t.changed("Kinds/Spend.md");
  await settle();
  assert.deepEqual(t.bg.breaksOf("Kinds/Spend.md").map((b) => b.name), ["Budget"]);
  t.f.files.get("Apps/Budget.md")!.fm = { ...BUDGET, panels: [{ ...BUDGET.panels[0], row: { amount: 4.5 } }, BUDGET.panels[1]] };
  t.changed("Apps/Budget.md");
  await settle();
  assert.deepEqual(t.bg.breaksOf("Kinds/Spend.md"), []);
  t.bg.stop();
});

test("an edit of an app's own keys is never the kind's: a problem it brings isn't listed on the kind", async () => {
  const t = vault();
  await t.bg.start();
  await settle();
  t.f.files.get("Apps/Budget.md")!.fm = { ...BUDGET, panels: [BUDGET.panels[0], { view: "number", source: "[[Nowhere]]" }] };
  t.changed("Apps/Budget.md");
  await settle();
  assert.deepEqual(t.bg.breaksOf("Kinds/Spend.md"), []);
  t.bg.stop();
});

test("an edit of a component lists each app that uses it and now has a problem, until the problem goes", async () => {
  const t = vault();
  await t.bg.start();
  await settle();
  t.f.files.get("Components/Ticker.md")!.fm = { ...TICKER, params: { symbol: "x" }, panels: [{ view: "text", text: "$symbol" }] };
  t.changed("Components/Ticker.md");
  await settle();
  assert.deepEqual(t.bg.breaksOf("Components/Ticker.md"), [{ path: "Apps/Trip.md", name: "Trip", problems: ['panel 1: [[Ticker]] has no param "sym" (it takes symbol)'] }]);
  t.f.files.get("Components/Ticker.md")!.fm = TICKER;
  t.changed("Components/Ticker.md");
  await settle();
  assert.deepEqual(t.bg.breaksOf("Components/Ticker.md"), []);
  t.bg.stop();
});

test("the map and the sidebar say an app whose keys have a problem needs a fix, not its last figure", async () => {
  const t = vault();
  await t.bg.start();
  await settle();
  t.f.files.get("Kinds/Spend.md")!.fm = { kind: "spend", fields: { amount: "number", memo: "text" } };
  t.changed("Kinds/Spend.md");
  await settle();
  const grants = { "Apps/Budget.md": ["kind:Kinds/Spend.md", "kind-write:Kinds/Spend.md"], "Apps/Old.md": ["kind:Kinds/Spend.md"], "Apps/Trip.md": [] };
  const map = buildMap(t.bg.list(), grants, [], []);
  const state = (name: string) => map.apps.find((a) => a.name === name)!.state;
  assert.deepEqual([state("Budget"), state("Old"), state("Trip")], ["broken", "broken", "allowed"]);
  // One that doesn't run anyway says why first: never opened, or paused until it is allowed again.
  const budgetIn = (g: Record<string, string[]>) => buildMap(t.bg.list(), g, [], []).apps.find((a) => a.name === "Budget")!.state;
  assert.deepEqual([budgetIn({}), budgetIn({ "Apps/Budget.md": [] })], ["not-opened", "paused"]);
  const side = sidebarModel(map, [], new Map([["Apps/Budget.md", "Coffees: 3"], ["Apps/Trip.md", "y"]]));
  const budget = side.apps.find((a) => a.name === "Budget")!;
  assert.deepEqual([budget.stateText, budget.headline], ["needs a fix", undefined]);
  assert.equal(side.apps.find((a) => a.name === "Trip")!.headline, "y");
  t.bg.stop();
});

test("on the kind's own note, a card lists each app the edit broke with its problem, and Show it goes to that app's line", async () => {
  const breaks = [
    { path: "Apps/Budget.md", name: "Budget", problems: [NUMBER_PROBLEM] },
    { path: "Apps/Trip.md", name: "Trip planner", problems: ["panel 2: [[Spend]] isn't a kind (a kind note has kind: and fields:)"] },
  ];
  let listed: typeof breaks = [];
  const listeners = new Set<() => void>();
  const t = fakeEnv({ "Kinds/Spend.md": { fm: { kind: "spend", fields: { amount: "number", memo: "text" } } } });
  const shown: [string, string][] = [];
  t.env.breaks = { list: (path) => (path === "Kinds/Spend.md" ? listed : []), subscribe: (cb) => { listeners.add(cb); return () => listeners.delete(cb); } };
  t.env.showProblem = (path, problem) => { shown.push([path, problem]); };
  const root = document.createElement("div");
  document.body.appendChild(root);
  const app = new AppController(root, "Kinds/Spend.md", t.env);
  app.load();
  await settle();
  assert.ok(!root.querySelector(".gz-breaks"), "no card while nothing broke");

  listed = breaks;
  for (const cb of listeners) cb();
  const card = root.querySelector(".gz-breaks");
  assert.equal(text(card?.querySelector(".gz-title")), "This edit gives 2 apps a problem:");
  assert.deepEqual([...card!.querySelectorAll("li")].map((li) => text(li.querySelector("span"))), [
    `Budget — ${NUMBER_PROBLEM}`,
    "Trip planner — panel 2: [[Spend]] isn't a kind (a kind note has kind: and fields:)",
  ]);
  card!.querySelectorAll("li")[1].querySelector("button")!.click();
  assert.deepEqual(shown, [["Apps/Trip.md", breaks[1].problems[0]]]);

  listed = [];
  for (const cb of listeners) cb();
  assert.ok(!root.querySelector(".gz-breaks"), "gone once fixed");
  app.dispose();
  assert.equal(listeners.size, 0);
});
