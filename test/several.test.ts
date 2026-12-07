import { document } from "./support/dom.ts";
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { undoEntry, undoMessage } from "../src/activity.ts";
import { AppController } from "../src/app.ts";
import { fakeEnv, listsIn } from "./support/fakes.ts";

// Several rows at once: in a table or list of rows the app may change, Shift-click, Cmd- or
// Ctrl-click and Shift+↑↓ choose several rows, and on a phone Select in the sheet puts a checkbox on
// each. The sheet then shows them as one: how many, the fields the panel edits, and Delete, each
// applied to every row in one write, one entry in the activity and one Undo.

const APP = "Apps/W.md";
const DATA = "Apps/W data.md";
const settle = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 10)); };
const text = (el: Element | null | undefined) => el?.textContent ?? "";
type Mods = { shiftKey?: boolean; metaKey?: boolean; ctrlKey?: boolean };
const click = (el: Element, mods: Mods = {}) =>
  el.dispatchEvent(Object.assign(new window.Event("click", { bubbles: true, cancelable: true }), { shiftKey: false, metaKey: false, ctrlKey: false, altKey: false, ...mods }));
const change = (el: Element) => el.dispatchEvent(new window.Event("change", { bubbles: true }));
const key = (el: Element, k: string, mods: Mods = {}) =>
  el.dispatchEvent(Object.assign(new window.Event("keydown", { bubbles: true, cancelable: true }), { key: k, shiftKey: false, metaKey: false, ctrlKey: false, altKey: false, ...mods }));
const choose = (select: HTMLSelectElement, value: string) => {
  for (const o of select.querySelectorAll("option")) o.toggleAttribute("selected", o.textContent === value);
  change(select);
};

const started: { dispose(): void }[] = [];
afterEach(() => {
  for (const s of started.splice(0)) s.dispose();
  document.body.classList.remove("is-mobile");
});

/** APP in its own tab, the active one, as AppView opens it (with a sheet, the activity and Undo). */
function open(notes: Parameters<typeof fakeEnv>[0]) {
  const t = fakeEnv(notes);
  t.env.log = (entry) => t.activity.add(entry);
  t.env.undo = async (id) => {
    const entry = (await t.activity.get(id))!;
    const r = await undoEntry(entry, t.undoIO);
    await t.activity.setUndone(id, r.undone);
    return undoMessage(r);
  };
  const leaf = document.body.createDiv({ cls: "workspace-leaf mod-active" });
  const root = leaf.createDiv();
  const c = new AppController(root, APP, t.env);
  c.openInPlace(() => {});
  started.push({ dispose: () => { c.dispose(); leaf.remove(); } });
  c.load();
  const sheet = () => root.querySelector("aside.gz-sheet")!;
  const isOpen = () => sheet().classList.contains("is-open");
  const title = () => text(sheet().querySelector(".gz-sheet-title"));
  const panel = (name: string) => [...root.querySelectorAll(".gz-panel")].find((p) => text(p.querySelector(".gz-title")) === name) as HTMLElement;
  const rows = (name: string) => [...panel(name).querySelectorAll("tbody tr:not(.gz-ledger-group), li.gz-selectable")] as HTMLElement[];
  const chosen = (name: string) => rows(name).map((r) => r.classList.contains("gz-selected"));
  const labels = () => [...sheet().querySelectorAll(".gz-sheet-field .gz-sheet-label")].map(text);
  const actions = () => [...sheet().querySelectorAll(".gz-sheet-actions > *")].map(text);
  const said = (name: string) => text(panel(name).nextElementSibling?.querySelector(".gz-notice-text"));
  const list = (k: string) => (listsIn(t.f.files.get(DATA)?.fm)?.[k] ?? []) as Record<string, unknown>[];
  return { ...t, c, root, sheet, isOpen, title, panel, rows, chosen, labels, actions, said, list };
}

const SPENT = {
  spend: [
    { at: "2026-11-15T09:00", amount: 5, category: "food", note: "Coffee" },
    { at: "2026-11-16T12:30", amount: 14, category: "food", note: "Lunch" },
    { at: "2026-11-17T19:00", amount: 30, category: "fun", note: "Film" },
    { at: "2026-11-18T08:00", amount: 700, category: "rent", note: "Rent" },
  ],
};
const APP_FM = {
  app: "W",
  data: { spend: { source: "spend", fields: { amount: "number", category: ["food", "rent", "fun"], note: "text" } } },
  panels: [{ view: "table", title: "Recent", source: "spend", columns: ["amount", "category", "note"], edit: ["category", "note"] }],
};
const spending = () => ({ [APP]: { fm: structuredClone(APP_FM) }, [DATA]: { fm: structuredClone(SPENT) } });

test("Shift-click chooses the rows from the one picked to the one clicked; the sheet shows them as N rows, with only the fields the panel edits, and Delete", async () => {
  const t = open(spending());
  await settle();
  const rows = t.rows("Recent");
  click(rows[0]);
  await settle();
  assert.equal(t.title(), "Coffee");
  click(rows[2], { shiftKey: true });
  await settle();
  assert.deepEqual(t.chosen("Recent"), [true, true, true, false]);
  assert.ok(t.isOpen());
  assert.equal(text(t.sheet().querySelector(".gz-sheet-kicker")), "Recent");
  assert.equal(t.title(), "3 rows");
  assert.deepEqual(t.labels(), ["category", "note"], "only what the panel edits; not amount, nor when they happened");
  assert.deepEqual(t.actions(), ["Delete"]);
  // Values that differ show as mixed, with nothing picked or typed.
  const category = t.sheet().querySelector(".gz-sheet-field select") as HTMLSelectElement;
  const note = t.sheet().querySelector(".gz-sheet-field input") as HTMLInputElement;
  assert.equal(text(category.querySelector("option[selected]")), "Mixed");
  assert.deepEqual([note.value, note.placeholder], ["", "Mixed"]);

  // Shift-click again reaches from the same row: the range shrinks to the first two, who share a category.
  click(rows[1], { shiftKey: true });
  await settle();
  assert.deepEqual(t.chosen("Recent"), [true, true, false, false]);
  assert.equal(t.title(), "2 rows");
  assert.equal(text(t.sheet().querySelector(".gz-sheet-field select option[selected]")), "food");

  // Picking one row opens its own sheet as before, and the others are no longer chosen.
  click(rows[3]);
  await settle();
  assert.deepEqual(t.chosen("Recent"), [false, false, false, true]);
  assert.equal(t.title(), "Rent");
  assert.deepEqual(t.labels(), ["amount", "category", "note", "at"]);
});

test("Cmd- or Ctrl-click adds a row to those chosen, or takes it out; down to one it is that row's sheet, down to none the sheet closes", async () => {
  const t = open(spending());
  await settle();
  const rows = t.rows("Recent");
  click(rows[1], { metaKey: true });
  await settle();
  assert.deepEqual(t.chosen("Recent"), [false, true, false, false]);
  assert.equal(t.title(), "Lunch");
  click(rows[3], { ctrlKey: true });
  await settle();
  assert.deepEqual(t.chosen("Recent"), [false, true, false, true]);
  assert.equal(t.title(), "2 rows");
  click(rows[0], { metaKey: true });
  await settle();
  assert.equal(t.title(), "3 rows");
  click(rows[1], { metaKey: true });
  click(rows[0], { ctrlKey: true });
  await settle();
  assert.deepEqual(t.chosen("Recent"), [false, false, false, true]);
  assert.equal(t.title(), "Rent");
  // A range then starts from the row left, not from the one just taken out.
  key(t.sheet(), "ArrowUp", { shiftKey: true });
  await settle();
  assert.deepEqual(t.chosen("Recent"), [false, false, true, true]);
  click(rows[2], { metaKey: true });
  await settle();
  assert.equal(t.title(), "Rent");
  click(rows[3], { metaKey: true });
  await settle();
  assert.ok(!t.isOpen());
  assert.deepEqual(t.chosen("Recent"), [false, false, false, false]);
});

test("a field set in the sheet goes on every row chosen in one write, one entry and one Undo; the rows stay chosen", async () => {
  const t = open(spending());
  await settle();
  const rows = t.rows("Recent");
  click(rows[0]);
  click(rows[2], { shiftKey: true });
  await settle();
  choose(t.sheet().querySelector(".gz-sheet-field select") as HTMLSelectElement, "rent");
  await settle();
  assert.deepEqual(t.list("spend").map((r) => r.category), ["rent", "rent", "rent", "rent"]);
  assert.deepEqual(t.notices, [], "said under the panel, not as a notice");
  assert.equal(t.said("Recent"), "Set category to rent on 3 rows");
  const entries = await t.activity.list(APP);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].changes.length, 3);
  assert.deepEqual(t.chosen("Recent"), [true, true, true, false]);
  assert.equal(t.title(), "3 rows");
  assert.equal(text(t.sheet().querySelector(".gz-sheet-field select option[selected]")), "rent", "now they share it");

  const note = t.sheet().querySelector(".gz-sheet-field input") as HTMLInputElement;
  note.value = "Out";
  change(note);
  await settle();
  assert.deepEqual(t.list("spend").map((r) => r.note), ["Out", "Out", "Out", "Rent"]);
  assert.equal(t.said("Recent"), "Set note to Out on 3 rows");
  assert.equal((await t.activity.list(APP)).length, 2);

  // Undo under the panel puts back what each row had.
  click(t.panel("Recent").nextElementSibling!.querySelector("button.gz-undo")!);
  await settle();
  assert.deepEqual(t.list("spend").map((r) => r.note), ["Coffee", "Lunch", "Film", "Rent"]);
  const [, set] = await t.activity.list(APP);
  assert.equal(undoMessage(await undoEntry(set, t.undoIO)), "Undid all 3 changes");
  assert.deepEqual(t.list("spend").map((r) => r.category), ["food", "food", "fun", "rent"]);
});

test("Delete takes every row chosen out in one write, closes the sheet, and says so with Undo, which puts them all back in their places", async () => {
  const t = open(spending());
  await settle();
  const rows = t.rows("Recent");
  click(rows[1]);
  click(rows[3], { shiftKey: true });
  await settle();
  click([...t.sheet().querySelectorAll(".gz-sheet-actions > button")].find((b) => text(b) === "Delete")!);
  await settle();
  assert.ok(!t.isOpen());
  assert.deepEqual(t.list("spend").map((r) => r.note), ["Coffee"]);
  assert.equal(t.said("Recent"), "Deleted 3 rows");
  assert.equal((await t.activity.list(APP)).length, 1);
  assert.deepEqual(t.chosen("Recent"), [false]);
  click(t.panel("Recent").nextElementSibling!.querySelector("button.gz-undo")!);
  await settle();
  assert.deepEqual(t.list("spend").map((r) => r.note), ["Coffee", "Lunch", "Film", "Rent"]);
  assert.deepEqual(t.chosen("Recent"), [false, false, false, false]);
});

test("⌫ on one of the rows chosen deletes them all as Delete does, in one entry and one Undo; on a row not chosen it deletes just that row", async () => {
  const t = open(spending());
  await settle();
  const rows = t.rows("Recent");
  click(rows[1]);
  click(rows[3], { shiftKey: true });
  await settle();
  assert.equal(t.title(), "3 rows");
  rows[2].focus();
  key(rows[2], "Backspace");
  await settle();
  assert.ok(!t.isOpen());
  assert.deepEqual(t.list("spend").map((r) => r.note), ["Coffee"]);
  assert.equal(t.said("Recent"), "Deleted 3 rows");
  assert.equal((await t.activity.list(APP)).length, 1);
  click(t.panel("Recent").nextElementSibling!.querySelector("button.gz-undo")!);
  await settle();
  assert.deepEqual(t.list("spend").map((r) => r.note), ["Coffee", "Lunch", "Film", "Rent"]);

  const again = t.rows("Recent");
  click(again[1]);
  click(again[2], { shiftKey: true });
  await settle();
  again[0].focus();
  key(again[0], "Backspace");
  await settle();
  assert.deepEqual(t.list("spend").map((r) => r.note), ["Lunch", "Film", "Rent"]);
});

test("Shift+↓ and ↑ reach a row further from a row in focus, then from the sheet; Escape takes them all back; Enter and ↓ alone pick one row as before", async () => {
  const t = open(spending());
  await settle();
  const rows = t.rows("Recent");
  rows[1].focus();
  key(rows[1], "ArrowDown", { shiftKey: true });
  await settle();
  assert.deepEqual(t.chosen("Recent"), [false, true, true, false]);
  assert.equal(t.title(), "2 rows");
  assert.equal(document.activeElement, t.sheet());
  key(t.sheet(), "ArrowDown", { shiftKey: true });
  await settle();
  assert.deepEqual(t.chosen("Recent"), [false, true, true, true]);
  key(t.sheet(), "ArrowDown", { shiftKey: true });
  await settle();
  assert.deepEqual(t.chosen("Recent"), [false, true, true, true], "the last row stays the last");
  key(t.sheet(), "ArrowUp", { shiftKey: true });
  key(t.sheet(), "ArrowUp", { shiftKey: true });
  await settle();
  assert.deepEqual(t.chosen("Recent"), [false, true, false, false]);
  assert.equal(t.title(), "Lunch", "back to the row it started from");
  key(t.sheet(), "ArrowUp", { shiftKey: true });
  await settle();
  assert.deepEqual(t.chosen("Recent"), [true, true, false, false], "and on past it");
  assert.equal(t.title(), "2 rows");

  assert.equal(t.c.closeSheet(), true);
  assert.ok(!t.isOpen());
  assert.deepEqual(t.chosen("Recent"), [false, false, false, false]);
  assert.equal(document.activeElement, rows[0], "the focus goes back to the row last reached");

  key(rows[2], "Enter");
  await settle();
  assert.equal(t.title(), "Film");
  key(t.sheet(), "ArrowDown");
  await settle();
  assert.deepEqual(t.chosen("Recent"), [false, false, false, true]);
  assert.equal(t.title(), "Rent");
});

test("on a phone, Select in a row's sheet puts a checkbox on each row: a tap checks a row, and Escape takes the checkboxes away", async () => {
  document.body.classList.add("is-mobile");
  const t = open(spending());
  await settle();
  const rows = t.rows("Recent");
  const box = (row: Element) => row.querySelector(".gz-choose input") as HTMLInputElement | null;
  click(rows[0]);
  await settle();
  assert.deepEqual(t.actions(), ["Delete", "Select"]);
  click([...t.sheet().querySelectorAll(".gz-sheet-actions > button")].find((b) => text(b) === "Select")!);
  await settle();
  assert.deepEqual(rows.map((r) => box(r)?.checked), [true, false, false, false]);
  assert.equal(t.title(), "Coffee", "still the row's own sheet");
  assert.ok(!t.actions().includes("Select"));
  click(rows[2]);
  await settle();
  assert.deepEqual(rows.map((r) => box(r)?.checked), [true, false, true, false]);
  assert.equal(t.title(), "2 rows");
  const fourth = box(rows[3])!;
  fourth.checked = true;
  change(fourth);
  await settle();
  assert.deepEqual(t.chosen("Recent"), [true, false, true, true]);
  assert.equal(t.title(), "3 rows");
  click(rows[0]);
  click(rows[2]);
  await settle();
  assert.deepEqual(rows.map((r) => box(r)?.checked), [false, false, false, true]);
  assert.equal(t.title(), "Rent", "one row checked is its own sheet");
  assert.equal(t.c.closeSheet(), true);
  assert.ok(rows.every((r) => !box(r)), "the checkboxes go");
  assert.deepEqual(t.chosen("Recent"), [false, false, false, false]);
  click(rows[1]);
  await settle();
  assert.equal(t.title(), "Lunch", "a tap opens one row again");
});

test("rows someone else wrote, in a shared kind, are left as they are and counted in what is said; only theirs chosen, nothing is written", async () => {
  const KIND = "Kinds/Chore.md";
  const KIND_DATA = "Kinds/Chore data.md";
  const CHORE = { kind: "chore", fields: { task: "text", who: ["Alex", "Sam"] }, share: { relay: "https://relay.test", key: { secret: "chore-key" } } };
  const BO = "bbbbbbbbbbbbbbbb";
  const chores = { chore: [
    { task: "Mop", who: "Sam", at: "2026-11-17T09:00" },
    { task: "Dishes", who: "Sam", at: "2026-11-17T10:00", by: "Bo", writer: BO },
    { task: "Bins", who: "Sam", at: "2026-11-17T11:00" },
    { task: "Laundry", who: "Sam", at: "2026-11-17T12:00", by: "Bo", writer: BO },
  ] };
  const t = open({
    [KIND]: { fm: CHORE }, [KIND_DATA]: { fm: chores },
    [APP]: { fm: { app: "W", panels: [{ view: "form", save: "[[Chore]]" }, { view: "table", title: "Chores", source: "[[Chore]]", sort: "task", columns: ["task", "who", "by"], edit: ["task", "who"] }] } },
  });
  await settle();
  const kept = async () => (await t.data.ledger!.state(KIND_DATA)).lists.get("chore")!.rows.map((r) => `${r.task} ${r.who}`);
  const deleteButton = () => [...t.sheet().querySelectorAll(".gz-sheet-actions > button")].find((b) => text(b) === "Delete")!;
  // Bins, Dishes, Laundry, Mop: all but Laundry.
  const rows = t.rows("Chores");
  click(rows[0]);
  click(rows[1], { shiftKey: true });
  click(rows[3], { metaKey: true });
  await settle();
  assert.equal(t.title(), "3 rows");
  choose([...t.sheet().querySelectorAll(".gz-sheet-field select")][0] as HTMLSelectElement, "Alex");
  await settle();
  assert.deepEqual(await kept(), ["Mop Alex", "Dishes Sam", "Bins Alex", "Laundry Sam"]);
  assert.equal(t.said("Chores"), "Set who to Alex on 2 rows; 1 row by Bo was left as it is");
  click(deleteButton());
  await settle();
  assert.deepEqual(await kept(), ["Dishes Sam", "Laundry Sam"]);
  assert.equal(t.said("Chores"), "Deleted 2 rows; 1 row by Bo was left as it is");
  const entries = (await t.activity.list(APP)).length;
  assert.equal(entries, 2);

  // Only Bo's rows chosen: nothing is written, the notice says why, and the sheet stays.
  const [dishes, laundry] = t.rows("Chores");
  click(dishes);
  click(laundry, { shiftKey: true });
  await settle();
  assert.equal(t.title(), "2 rows");
  click(deleteButton());
  await settle();
  assert.deepEqual(await kept(), ["Dishes Sam", "Laundry Sam"]);
  assert.deepEqual(t.notices, ["2 rows by Bo were left as they are"]);
  assert.equal((await t.activity.list(APP)).length, entries);
  assert.ok(t.isOpen());
});

test("Shift- and Cmd-click pick one row as a plain click does where the rows can't be changed here, and a list's rows chosen offer only Delete", async () => {
  const notes = {
    "Books/Dune.md": { fm: { status: "read" } },
    "Books/Emma.md": { fm: { status: "reading" } },
    "Books/Ubik.md": { fm: { status: "read" } },
  };
  const t = open({
    ...notes,
    [APP]: { fm: { app: "W", panels: [{ view: "table", title: "Books", source: "notes", from: "Books", sort: "name", columns: ["name", "status"], edit: ["status"] }] } },
  });
  await settle();
  const rows = t.rows("Books");
  click(rows[0]);
  click(rows[2], { shiftKey: true });
  await settle();
  assert.deepEqual(t.chosen("Books"), [false, false, true]);
  assert.equal(t.title(), "Ubik");
  click(rows[1], { metaKey: true });
  await settle();
  assert.deepEqual(t.chosen("Books"), [false, true, false]);

  const l = open({
    [APP]: { fm: { app: "W", panels: [{ view: "list", title: "Spent", source: "spend", item: "{note}" }] } },
    [DATA]: { fm: structuredClone(SPENT) },
  });
  await settle();
  const items = l.rows("Spent");
  click(items[0]);
  click(items[1], { shiftKey: true });
  await settle();
  assert.equal(l.title(), "2 rows");
  assert.deepEqual(l.labels(), []);
  assert.deepEqual(l.actions(), ["Delete"]);
  click([...l.sheet().querySelectorAll(".gz-sheet-actions > button")].find((b) => text(b) === "Delete")!);
  await settle();
  assert.deepEqual(l.list("spend").map((r) => r.note), ["Film", "Rent"]);
  assert.equal(l.said("Spent"), "Deleted 2 rows");
});
