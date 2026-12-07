import { document } from "./support/dom.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { undoEntry } from "../src/activity.ts";
import { fakeBackground, savedAt } from "./support/fakes.ts";

const { obsidian } = await import("./support/plugin.ts");
const { LineBox, MAX_RECENT, RecentLines, withRecent } = await import("../src/capture-command.ts");

// A notice with Undo is drawn into a fragment, as Obsidian's global makes one; a hint is marked as an error with Obsidian's toggleClass.
Object.assign(globalThis, { createFragment: (fill: (el: HTMLElement) => void) => { const el = document.createElement("div"); fill(el); return el; } });
Object.assign(window.Element.prototype, { toggleClass(this: Element, cls: string, on: boolean) { this.classList.toggle(cls, on); } });
const settle = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 10)); };
const press = (el: Element, key: string) => {
  const e = Object.assign(new window.Event("keydown", { cancelable: true }), { key, shiftKey: false, altKey: false, ctrlKey: false, metaKey: false, isComposing: false });
  el.dispatchEvent(e);
  return e.defaultPrevented;
};
const text = (el: Element | null | undefined) => el?.textContent ?? "";

// Several capture lines at once in Do…: each line that only saves a row runs, all of them one
// change in the activity log with one Undo; the others say why and change nothing.

const SPEND = "Kinds/Spend.md";
const DOSE = "Kinds/Dose.md";
const NOTES = {
  [SPEND]: { fm: { kind: "spend", shortcut: "spend", fields: { amount: "number", category: ["food", "home"], memo: "text" } } },
  [DOSE]: { fm: { kind: "dose", shortcut: "dose", fields: { med: ["A", "B"] } } },
  "Apps/Inbox.md": { fm: { app: "i", panels: [{ view: "form", title: "Jot", alias: "jot", fields: { text: "text" }, append: "Inbox", line: "- {text}" }] } },
};

const rows = async (t: ReturnType<typeof fakeBackground>, path: string, list: string) =>
  (await t.env.store!(path.replace(/\.md$/, " data.md"), path).rows(list)).map((r) => ({ ...r }));

test("three lines run as one change: each keeps its own @when, each app's activity holds its own rows, and Undo of those entries takes them all back", async () => {
  const t = fakeBackground(NOTES);
  await t.bg.start();
  const r = await t.bg.captureLines(["spend 14.5 food lunch @yday 13:00", "dose A @8am", "spend 1200 home rent @2026-12-01 09:00"], "shortcut");
  assert.deepEqual(r.results.map((x) => x.ok), [true, true, true]);
  assert.equal(r.told, "Ran 3 lines: 2 rows in Spend, 1 row in Dose");
  assert.deepEqual(await rows(t, SPEND, "spend"), [
    { amount: 14.5, category: "food", memo: "lunch", at: savedAt("2026-11-17T13:00") },
    { amount: 1200, category: "home", memo: "rent", at: savedAt("2026-12-01T09:00"), line: "planned" },
  ]);
  assert.deepEqual(await rows(t, DOSE, "dose"), [{ med: "A", at: savedAt("2026-11-18T08:00") }]);
  const [spend] = await t.activity.list(SPEND);
  const [dose] = await t.activity.list(DOSE);
  assert.equal((await t.activity.list()).length, 2, "one entry for each app the lines wrote to");
  assert.deepEqual([spend.what, spend.changes.length, dose.what, dose.changes.length], ["Ran 2 lines: 2 rows in Spend", 2, "Ran 1 line: 1 row in Dose", 1]);
  assert.deepEqual(r.entryIds, [spend.id, dose.id]);
  assert.deepEqual(t.notices, [], "nothing told by the lines themselves");
  for (const entry of [dose, spend]) await undoEntry(entry, t.undoIO);
  assert.deepEqual([await rows(t, SPEND, "spend"), await rows(t, DOSE, "dose")], [[], []]);
});

test("a line that wrote part of what it does is told as only partly run, and its part is kept to undo, not left to run again", async () => {
  const notes = { ...NOTES, [DOSE]: { fm: { ...NOTES[DOSE].fm, match: { med: "exact", at: "2h" } } } };
  const t = fakeBackground(notes);
  const plain = t.env.store!;
  // The row is saved, then reading the rows it would settle fails.
  t.env.store = (dataPath, appPath) => {
    const s = plain(dataPath, appPath);
    return dataPath === "Kinds/Dose data.md" ? { ...s, rows: async () => { throw new Error("the disk is full"); } } : s;
  };
  await t.bg.start();
  const r = await t.bg.captureLines(["spend 3 food coffee", "dose A"], "shortcut");
  assert.deepEqual(r.results.map((x) => [x.ok, x.partly]), [[true, undefined], [false, true]]);
  assert.equal(r.told, "Ran 2 lines: 1 row in Spend, 1 row in Dose; 1 line only partly ran: dose A");
  const [dose] = await t.activity.list(DOSE);
  assert.equal(dose.changes.length, 1, "what it wrote is kept, to undo");
  assert.equal(r.entryIds?.length, 2);
  // In Do…, it leaves the box with the lines that ran.
  const el = document.createElement("div");
  const kept = { text: undefined as string | undefined };
  const recent = new RecentLines({ read: async () => kept.text, write: async (s) => { kept.text = s; } });
  const box = new LineBox({ background: t.bg } as never, el, "", () => {}, undefined, undefined, { recent });
  box.input.value = "spend 4 food tea\ndose B";
  await box.show();
  obsidian.Notice.shown.length = 0;
  assert.equal(await box.submit(), true);
  assert.equal(box.input.value, "");
  assert.deepEqual(obsidian.Notice.shown.map((n) => text(n as unknown as Element)), ["Ran 2 lines: 1 row in Spend, 1 row in Dose; 1 line only partly ran: dose B. Undo"]);
  box.stop();
});

test("a line that can't be read, or that does more than save a row, changes nothing and says why; the others run", async () => {
  const t = fakeBackground(NOTES);
  await t.bg.start();
  const r = await t.bg.captureLines(["spend 3 food coffee", "spend lots", "jot call the bank", "dose B"], "shortcut");
  assert.deepEqual(r.results.map((x) => [x.ok, x.error]), [
    [true, undefined],
    [false, "amount must be a number, not “lots”"],
    [false, "it adds a line to a note; run this line on its own"],
    [true, undefined],
  ]);
  assert.equal(r.told, "Ran 2 lines: 1 row in Spend, 1 row in Dose");
  assert.equal(t.f.files.get("Inbox.md"), undefined, "the line that appends ran nothing");
  assert.deepEqual(t.notices, []);
  assert.equal((await t.activity.list()).length, 2);
  // Nothing ran: nothing is kept, and nothing is told.
  const none = await t.bg.captureLines(["spend lots", "jot x"], "shortcut");
  assert.deepEqual([none.told, none.entryIds, (await t.activity.list()).length], [undefined, undefined, 2]);
});

test("as one of several lines, the preview says a line that does more than save a row must run on its own; alone, it runs as before", async () => {
  const t = fakeBackground(NOTES);
  await t.bg.start();
  const several = await t.bg.previewLine("jot call the bank", true);
  assert.deepEqual([several.parsed.ok, !several.parsed.ok && several.parsed.error], [false, "it adds a line to a note; run this line on its own"]);
  assert.ok((await t.bg.previewLine("jot call the bank")).parsed.ok);
  assert.ok((await t.bg.previewLine("spend 3 food coffee", true)).parsed.ok);
});

test("a capture link carrying several lines is refused whole, as any link's value with a line break is", async () => {
  const t = fakeBackground(NOTES);
  t.captureKeys.set("ck1", { spend: `${SPEND}#spend` });
  await t.bg.start();
  await t.bg.runCaptureLink({ key: "ck1", line: "spend 3 food coffee\nspend 4 food tea" });
  assert.deepEqual(t.notices, ["A capture link couldn't run “spend 3 food coffee\nspend 4 food tea”: a capture line is one line"]);
  assert.deepEqual(await rows(t, SPEND, "spend"), []);
  assert.equal((await t.activity.list()).length, 0);
});

test("in Do…, each of several lines shows whether it's ready; Enter runs the ready ones, which leave the box, and the others stay with why", async () => {
  const t = fakeBackground(NOTES);
  await t.bg.start();
  const el = document.createElement("div");
  const kept = { text: undefined as string | undefined };
  const recent = new RecentLines({ read: async () => kept.text, write: async (s) => { kept.text = s; } });
  const plugin = {
    background: t.bg,
    activity: t.activity,
    async undo(entry: Awaited<ReturnType<typeof t.activity.list>>[number]) {
      const r = await undoEntry(entry, t.undoIO);
      await t.activity.setUndone(entry.id, r.undone);
      return r;
    },
  };
  const box = new LineBox(plugin as never, el, "", () => {}, undefined, undefined, { recent });
  assert.equal(box.input.tagName, "TEXTAREA");
  box.input.value = "spend 3 food coffee\nspend lots\n\njot call the bank\ndose B";
  await box.show();
  const lines = [...el.querySelectorAll(".gz-capture-line")];
  assert.deepEqual(lines.map((li) => [li.classList.contains("is-ready"), text(li.querySelector(".gz-capture-line-text"))]), [
    [true, "spend 3 food coffee"], [false, "spend lots"], [false, "jot call the bank"], [true, "dose B"],
  ]);
  assert.equal(text(lines[2].querySelector(".gz-capture-line-said")), "it adds a line to a note; run this line on its own");
  assert.equal(text(el.querySelector(".gz-capture-hint")), "2 of 4 lines ready · Enter runs those; the rest stay to fix");
  obsidian.Notice.shown.length = 0;
  assert.equal(await box.submit(), false, "lines are left to fix");
  assert.equal(box.input.value, "spend lots\njot call the bank");
  assert.deepEqual(obsidian.Notice.shown.map((n) => text(n as unknown as Element)), ["Ran 2 lines: 1 row in Spend, 1 row in Dose. Undo"]);
  assert.equal((await t.activity.list()).length, 2, "one entry in each app's activity");
  assert.deepEqual([...el.querySelectorAll(".gz-capture-line-text")].map(text), ["spend lots", "jot call the bank"]);
  // The notice's one Undo takes back what every app got.
  const undo = (obsidian.Notice.shown[0] as unknown as Element).querySelector("a")!;
  undo.dispatchEvent(new window.Event("click", { cancelable: true }));
  await settle();
  assert.deepEqual([await rows(t, SPEND, "spend"), await rows(t, DOSE, "dose")], [[], []]);
  assert.equal(obsidian.Notice.shown.at(-1), "Undid all 2 changes");
  // A question or a what-if never goes in with others.
  box.input.value = "? spend this month\nwhat if spend 5 food\ndose A";
  await box.show();
  assert.deepEqual([...el.querySelectorAll(".gz-capture-line-said")].map(text).slice(0, 2), ["a question saves nothing; ask it on its own", "what if opens an app; run this line on its own"]);
  assert.equal(await box.submit(), false);
  assert.equal(box.input.value, "? spend this month\nwhat if spend 5 food");
  await settle();
  assert.deepEqual(JSON.parse(kept.text!), ["dose A", "dose B", "spend 3 food coffee"], "the lines that ran, newest first");
  // A line left only because it can't run among others is ready once it's alone: why it stayed isn't kept as its refusal.
  box.input.value = "spend 4 food tea\njot call the bank";
  await box.show();
  assert.equal(await box.submit(), false);
  assert.equal(box.input.value, "jot call the bank");
  await box.show();
  const hint = el.querySelector(".gz-capture-hint")!;
  assert.equal(hint.classList.contains("gz-error-text"), false, text(hint));
  assert.doesNotMatch(text(hint), /on its own/);
  assert.equal(await box.submit(), true, "alone, it runs");
});

test("in Do…, with nothing typed, ↑ and ↓ bring back the lines run on this device, newest first; typing stops it", async () => {
  const t = fakeBackground(NOTES);
  await t.bg.start();
  const el = document.createElement("div");
  const kept = { text: JSON.stringify(["dose B", "spend 3 food coffee"]) as string | undefined };
  const recent = new RecentLines({ read: async () => kept.text, write: async (s) => { kept.text = s; } });
  await settle();
  const box = new LineBox({ background: t.bg } as never, el, "", () => {}, undefined, undefined, { recent });
  const input = box.input;
  assert.equal(press(input, "ArrowDown"), false, "nothing newer than an empty box");
  assert.ok(press(input, "ArrowUp"));
  assert.equal(input.value, "dose B");
  assert.ok(press(input, "ArrowUp"));
  assert.equal(input.value, "spend 3 food coffee");
  assert.equal(press(input, "ArrowUp"), false, "nothing older");
  assert.ok(press(input, "ArrowDown"));
  assert.equal(input.value, "dose B");
  assert.ok(press(input, "ArrowDown"));
  assert.equal(input.value, "");
  // A line being typed keeps its arrows.
  input.value = "spend 4";
  input.dispatchEvent(new window.Event("input"));
  assert.equal(press(input, "ArrowUp"), false);
  assert.equal(input.value, "spend 4");
  box.stop();
  // Next's line takes one line and brings back nothing.
  const next = new LineBox({ background: t.bg } as never, document.createElement("div"), "", () => {});
  assert.deepEqual([next.input.tagName, press(next.input, "ArrowUp"), next.input.value], ["INPUT", false, ""]);
});

test("the lines kept for ↑ are the newest 50, each once, a line run again moving up", () => {
  assert.deepEqual(withRecent(["b", "a"], ["c", "a"]), ["a", "c", "b"]);
  const many = Array.from({ length: 60 }, (_, i) => `spend ${i}`);
  const kept = withRecent([], many);
  assert.equal(kept.length, MAX_RECENT);
  assert.deepEqual([kept[0], kept.at(-1)], ["spend 59", "spend 10"]);
});
