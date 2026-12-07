import { document } from "./support/dom.ts";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { afterEach, test } from "node:test";
import { describeChange, undoEntry, undoMessage } from "../src/activity.ts";
import { AppController } from "../src/app.ts";
import { AppWrites } from "../src/app-writes.ts";
import type { NoteReader } from "../src/expand.ts";
import { propertiesUsed } from "../src/pull.ts";
import { noteSettings, settingsChanges } from "../src/app-settings.ts";
import { readSpec } from "../src/spec.ts";
import { fakeEnv } from "./support/fakes.ts";
import { parseYaml } from "./support/yaml.ts";

// An app's settings: every value its keys read from its own note as $this.<name>, and the with:
// values of the kit it is, each with where it is used, set from the tab's menu as one change.

const GALLERY = new URL("../gallery/", import.meta.url);
const NOW = new Date(2026, 10, 18, 12, 0);
const settle = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 10)); };
const text = (el: Element | null | undefined) => el?.textContent ?? "";

const started: { dispose(): void }[] = [];
afterEach(() => {
  for (const s of started.splice(0)) s.dispose();
});

function galleryFm(path: string): Record<string, unknown> {
  const source = readFileSync(new URL(path, GALLERY), "utf8");
  const m = source.match(/^---\n([\s\S]*?)\n---\n?/);
  return (m ? parseYaml(m[1]) : {}) as Record<string, unknown>;
}

/** The apps, components and kinds of the gallery, as links find them. */
const reader: NoteReader = (() => {
  const all: Record<string, Record<string, unknown>> = {};
  for (const folder of ["Apps", "Components", "Kinds"]) {
    for (const n of readdirSync(new URL(`${folder}/`, GALLERY)).filter((x) => x.endsWith(".md") && !x.endsWith(" data.md"))) all[`${folder}/${n}`] = galleryFm(`${folder}/${n}`);
  }
  return { resolve: (link) => Object.keys(all).find((p) => p === `${link}.md` || p.endsWith(`/${link}.md`)), frontmatter: (path) => all[path] };
})();

const specOf = (path: string, fm = reader.frontmatter(path)!) => {
  const r = readSpec(fm, { path, notes: reader, now: NOW });
  assert.ok(r?.spec, JSON.stringify(r?.errors));
  return r.spec;
};

test("Budget reads limit from its own note, in the alert of one panel and the max of another", () => {
  const used = propertiesUsed(specOf("Apps/Budget.md"));
  assert.deepEqual([...used], [["limit", ["the alert of The month lands at", "the max of Against my limit"]]]);
});

test("Vitals reads each target, in an alert, a goal and the formulas of a data block, which counts once", () => {
  const used = propertiesUsed(specOf("Apps/Vitals.md"));
  assert.deepEqual([...used.keys()], ["weight_target", "systolic_target", "diastolic_target", "pulse_target", "sleep_target"]);
  const weight = used.get("weight_target")!;
  assert.deepEqual(weight.slice(0, 2), ["the alert of Weight", "the compute of readings"]);
  assert.ok(weight.includes("the goal of Weight, last 90 days"), weight.join(" | "));
  assert.equal(weight.filter((u) => u === "the compute of readings").length, 1);
  // A formula that reads two targets at once counts for each.
  assert.ok(used.get("diastolic_target")!.includes("the compute of pressure"), used.get("diastolic_target")!.join(" | "));
});

test("titles, where, a row formula and a component's with read $this too; a panel with no title is named by its place", () => {
  const used = propertiesUsed(specOf("Apps/Trip planner.md"));
  assert.ok(used.get("city")!.some((u) => u.startsWith("the where of")), used.get("city")!.join(" | "));
  assert.ok(used.get("rate")!.some((u) => u.startsWith("the row of")), used.get("rate")!.join(" | "));
  assert.ok(used.has("departs") && used.has("returns") && used.has("budget") && used.has("lat"));

  const spec = specOf("Apps/X.md", { app: "x", panels: [{ view: "text", title: "Hi $this.who", text: "x" }, { view: "progress", source: "s", field: "n", max: "$this.cap" }] });
  assert.deepEqual([...propertiesUsed(spec)], [["who", ["the title of panel 1"]], ["cap", ["the max of panel 2"]]]);
});

test("the settings list each value with what the note holds now; one the note lacks is missing, and a list isn't a field", () => {
  const fm = { ...reader.frontmatter("Apps/Budget.md")! };
  const spec = specOf("Apps/Budget.md", fm);
  assert.deepEqual(noteSettings(spec, fm, reader, "Apps/Budget.md"), [
    { name: "limit", in: "property", value: 2500, uses: ["the alert of The month lands at", "the max of Against my limit"] },
  ]);
  delete fm.limit;
  assert.deepEqual(noteSettings(specOf("Apps/Budget.md", fm), fm, reader, "Apps/Budget.md").map((s) => [s.name, s.value]), [["limit", undefined]]);

  const listed = { app: "x", tags: ["a", "b"], panels: [{ view: "text", title: "$this.tags.0", text: "x" }, { view: "text", text: "{x}", title: "$this.tags" }] };
  assert.deepEqual(noteSettings(specOf("Apps/X.md", listed), listed, reader, "Apps/X.md"), []);
});

test("an app that is one kit lists each value its with: gives, or the kit's default, with where the kit uses it", () => {
  const fm = reader.frontmatter("Apps/Practice.md")!;
  const settings = noteSettings(specOf("Apps/Practice.md"), fm, reader, "Apps/Practice.md");
  assert.deepEqual(settings.map((s) => [s.name, s.in, s.value]), [["what", "with", "practice"], ["unit", "with", "minutes"], ["goal", "with", 30]]);
  const goal = settings.find((s) => s.name === "goal")!;
  assert.deepEqual(goal.uses, ["the goal of My practice against my goal"]);
  assert.deepEqual(settings.find((s) => s.name === "unit")!.uses, ["the unit of Latest", "the unit of This week", "the unit of My practice against my goal"]);
  assert.equal(settings.find((s) => s.name === "what")!.uses[0], "the title of Log my practice");

  // A param the app leaves to the kit's default is listed with the default; one it fills from the note is the note's property.
  const own = { app: "x", use: "[[Tracker kit]]", with: { what: "reading", goal: "$this.target" }, target: 40 };
  const s = noteSettings(specOf("Apps/X.md", own), own, reader, "Apps/X.md");
  assert.deepEqual(s.map((x) => [x.name, x.in, x.value]), [["target", "property", 40], ["what", "with", "reading"], ["unit", "with", "minutes"]]);
  assert.deepEqual(s.find((x) => x.name === "target")!.uses, ["the goal of My reading against my goal"]);
});

test("what Save writes: only the fields changed, typed as the value was; a missing one when given, a number when it reads as one", () => {
  const values = [
    { name: "limit", in: "property" as const, value: 2500, uses: [] },
    { name: "city", in: "property" as const, value: "Tokyo", uses: [] },
    { name: "departs", in: "property" as const, value: "2026-12-01", uses: [] },
    { name: "cap", in: "property" as const, value: undefined, uses: [] },
    { name: "rate", in: "property" as const, value: undefined, uses: [] },
    { name: "goal", in: "with" as const, value: 30, uses: [] },
    { name: "unit", in: "with" as const, value: "minutes", uses: [] },
  ];
  const same = { "property:limit": "2500", "property:city": "Tokyo", "property:departs": "2026-12-01", "property:cap": "", "property:rate": "", "with:goal": "30", "with:unit": "minutes" };
  assert.deepEqual(settingsChanges(values, same), { properties: {}, with: {} });
  const changed = { "property:limit": "3000.5", "property:city": "Osaka", "property:departs": "2026-12-03", "property:cap": "12", "property:rate": "high", "with:goal": "45", "with:unit": "hours" };
  assert.deepEqual(settingsChanges(values, changed), {
    properties: { limit: 3000.5, city: "Osaka", departs: "2026-12-03", cap: 12, rate: "high" },
    with: { goal: 45, unit: "hours" },
  });
  // A number field that doesn't hold a number, and a field left empty, keep what they were.
  assert.deepEqual(settingsChanges(values, { "property:limit": "lots", "property:city": "" }), { properties: {}, with: {} });
  // A property and a with: param of one name are two fields: each writes only its own.
  const both = [{ name: "goal", in: "property" as const, value: 30, uses: [] }, { name: "goal", in: "with" as const, value: 30, uses: [] }];
  assert.deepEqual(settingsChanges(both, { "with:goal": "45" }), { properties: {}, with: { goal: 45 } });
  assert.deepEqual(settingsChanges(both, { "property:goal": "40" }), { properties: { goal: 40 }, with: {} });
});

/** Writes for APP on a fake vault, logged and undone as in Obsidian. */
function writer(notes: Parameters<typeof fakeEnv>[0], appPath: string) {
  const t = fakeEnv(notes);
  t.env.log = (entry) => t.activity.add(entry);
  const app = new AppWrites(t.env, { appPath, hostPath: appPath, dataPath: () => "Apps/X data.md", checklistName: (k) => k, expect: () => [] });
  return { ...t, app };
}

test("Save writes the properties and the with: entries in one change, one entry, which one Undo puts back; a missing property is added, then taken out again", async () => {
  const APP = "Apps/Practice.md";
  const t = writer({ [APP]: { fm: { app: "x", use: "[[Tracker kit]]", with: { what: "practice", unit: "minutes" }, limit: 2500 } } }, APP);
  const done = await t.app.setSettings({ limit: 3000, cap: 12 }, { goal: 45, unit: "hours" });
  assert.equal(done.written, true);
  const fm = t.f.files.get(APP)!.fm!;
  assert.deepEqual([fm.limit, fm.cap, fm.with], [3000, 12, { what: "practice", unit: "hours", goal: 45 }]);
  const entries = await t.activity.list(APP);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].id, done.entry);
  assert.equal(entries[0].what, "Settings");
  assert.deepEqual(entries[0].changes.map(describeChange), [
    "Set limit of Practice to 3000 (was 2500)",
    "Set cap of Practice to 12",
    'Set with of Practice to {"what":"practice","unit":"hours","goal":45} (was {"what":"practice","unit":"minutes"})',
  ]);
  assert.equal(undoMessage(await undoEntry(entries[0], t.undoIO)), "Undid all 3 changes");
  assert.deepEqual(t.f.files.get(APP)!.fm, { app: "x", use: "[[Tracker kit]]", with: { what: "practice", unit: "minutes" }, limit: 2500 });
  assert.ok(!Object.hasOwn(t.f.files.get(APP)!.fm!, "cap"));
});

test("Save with nothing changed writes nothing; a note that is gone says so", async () => {
  const t = writer({ "Apps/X.md": { fm: { app: "x", limit: 1 } } }, "Apps/X.md");
  assert.deepEqual(await t.app.setSettings({}, {}), { written: false });
  assert.deepEqual(t.writes, []);
  assert.equal((await t.activity.list("Apps/X.md")).length, 0);
  const gone = writer({}, "Apps/Gone.md");
  assert.deepEqual(await gone.app.setSettings({ limit: 2 }, {}), { written: false });
});

test("in the app: the settings come from the app as it is, Save redraws it and says so under the header with Undo", async () => {
  const APP = "Apps/Budget.md";
  const t = fakeEnv({
    [APP]: { fm: { app: "B", limit: 100, panels: [{ view: "progress", title: "Against my limit", source: "spend", field: "amount", agg: "sum", max: "$this.limit" }] } },
    "Apps/Budget data.md": { fm: { spend: [{ at: "2026-11-17", amount: 50 }] } },
  });
  t.env.log = (entry) => t.activity.add(entry);
  t.env.undo = async (id) => undoMessage(await undoEntry((await t.activity.get(id))!, t.undoIO));
  const root = document.createElement("div");
  document.body.appendChild(root);
  const c = new AppController(root, APP, t.env);
  c.openInPlace(() => {});
  started.push(c);
  c.load();
  await settle();
  const shown = () => text(root.querySelector(".gz-panel"));
  assert.match(shown(), /50% of 100/, shown());
  assert.deepEqual(c.settings().map((s) => [s.name, s.value, s.uses]), [["limit", 100, ["the max of Against my limit"]]]);
  await c.saveSettings({ properties: { limit: 200 }, with: {} });
  await settle();
  assert.equal(t.f.files.get(APP)!.fm!.limit, 200);
  assert.deepEqual(c.settings().map((s) => s.value), [200]);
  assert.match(shown(), /25% of 200/, shown());
  const under = root.querySelector(".gz-header")!.nextElementSibling!;
  assert.ok(under.classList.contains("gz-addline-under"), "said just under the app's header");
  assert.equal(text(under.querySelector(".gz-notice-text")), "Set limit to 200");
  under.querySelector<HTMLButtonElement>("button.gz-undo")!.click();
  await settle();
  assert.equal(t.f.files.get(APP)!.fm!.limit, 100);
});

test("in the app: what Save did is still said under the header when the app hears of the note's new values only after it was said, as in Obsidian", async () => {
  const APP = "Apps/Budget.md";
  const t = fakeEnv({
    [APP]: { fm: { app: "B", limit: 100, panels: [{ view: "progress", title: "Against my limit", source: "spend", field: "amount", agg: "sum", max: "$this.limit" }] } },
    "Apps/Budget data.md": { fm: { spend: [{ at: "2026-11-17", amount: 50 }] } },
  });
  t.env.log = (entry) => t.activity.add(entry);
  t.env.undo = async (id) => undoMessage(await undoEntry((await t.activity.get(id))!, t.undoIO));
  // Obsidian's metadata cache tells of the write a moment later, once the entry is kept and said.
  t.env.updateFrontmatter = async (path, fn) => {
    const note = t.f.files.get(path);
    if (!note) return false;
    note.fm ??= {};
    fn(note.fm);
    return true;
  };
  const root = document.createElement("div");
  document.body.appendChild(root);
  const c = new AppController(root, APP, t.env);
  c.openInPlace(() => {});
  started.push(c);
  c.load();
  await settle();
  await c.saveSettings({ properties: { limit: 200 }, with: {} });
  await settle();
  t.changed(APP);
  await settle();
  assert.match(text(root.querySelector(".gz-panel")), /25% of 200/);
  const under = root.querySelector(".gz-header")!.nextElementSibling;
  assert.ok(under?.classList.contains("gz-addline-under"), "said just under the app's new header");
  assert.equal(text(under?.querySelector(".gz-notice-text")), "Set limit to 200");
});
