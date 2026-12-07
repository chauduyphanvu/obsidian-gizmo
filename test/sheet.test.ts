import { document } from "./support/dom.ts";
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { AppController, type Hosting } from "../src/app.ts";
import { PAST } from "../src/ledger-store.ts";
import { pastEnv } from "../src/replay.ts";
import { fakeEnv, listsIn } from "./support/fakes.ts";

// The side sheet: in an app's own tab, a row, card, bar or day picked opens one sheet beside the app,
// holding what was picked (its name, detail and fields), the panels that wait for the pick, and its
// actions. On the grid, in an embed or a lens, a pick stays in its panel as before.

const APP = "Apps/W.md";
const DATA = "Apps/W data.md";
const settle = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 10)); };
const text = (el: Element | null | undefined) => el?.textContent ?? "";
const click = (el: Element) => el.dispatchEvent(new window.Event("click", { bubbles: true, cancelable: true }));
const change = (el: Element) => el.dispatchEvent(new window.Event("change", { bubbles: true }));
const key = (el: Element, k: string) => {
  const e = new window.Event("keydown", { bubbles: true, cancelable: true }) as Event & { key: string };
  Object.defineProperty(e, "key", { value: k });
  el.dispatchEvent(e);
};

const started: { dispose(): void }[] = [];
afterEach(() => {
  for (const s of started.splice(0)) s.dispose();
});

/** Every icon drawn, by the element it was drawn in. */
const icons = new Map<Element, string>();

/**
 * APP on a fake vault, in its own tab as AppView opens it (with a sheet), or `grid`ded, or hosted;
 * `edit` changes a note as Obsidian would and delivers the change.
 */
function setup(notes: Parameters<typeof fakeEnv>[0], opts: { hosting?: Hosting; env?: (env: ReturnType<typeof fakeEnv>["env"]) => ReturnType<typeof fakeEnv>["env"] } = {}) {
  const t = fakeEnv(notes);
  const root = document.createElement("div");
  document.body.appendChild(root);
  const app = new AppController(root, opts.hosting?.hostPath ?? APP, opts.env ? opts.env(t.env) : t.env, opts.hosting);
  app.openInPlace((el, name) => icons.set(el, name));
  started.push(app);
  app.load();
  const edit = async (path: string, change: (fm: Record<string, unknown>) => void) => {
    const note = t.f.files.get(path) ?? {};
    note.fm ??= {};
    change(note.fm);
    t.f.files.set(path, note);
    t.changed(path);
    await settle();
  };
  const widen = async (width: number) => {
    Object.defineProperty(root.querySelector(".gizmo"), "clientWidth", { value: width, configurable: true });
    app.resize();
    for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 10));
  };
  const sheet = () => root.querySelector("aside.gz-sheet") as HTMLElement | null;
  const isOpen = () => !!sheet()?.classList.contains("is-open");
  const panel = (title: string) => [...root.querySelectorAll(".gz-panel")].find((p) => text(p.querySelector(".gz-title")) === title) as HTMLElement | undefined;
  const rows = (title: string) => [...panel(title)!.querySelectorAll("tbody tr:not(.gz-ledger-group)")];
  return { ...t, app, root, edit, widen, sheet, isOpen, panel, rows };
}

const SPEND = { spend: [{ at: "2026-11-17", amount: 5, note: "Coffee" }, { at: "2026-11-18", amount: 7, note: "Lunch" }] };
const RECENT = { view: "table", title: "Recent", source: "spend", columns: ["at", "amount", "note"], select: "pick" };
const PICKED = { view: "text", title: "Picked", text: "Picked $pick.amount" };

test("a pick opens one sheet beside the app: the panel's title, the row's name, and the panels that wait for the pick, moved in", async () => {
  const s = setup({ [APP]: { fm: { app: "x", panels: [RECENT, PICKED] } }, [DATA]: { fm: SPEND } });
  await settle();
  const shell = s.root.querySelector(".gizmo")!;
  const aside = s.sheet()!;
  // Closed, it waits last in the shell, out of sight and out of reach.
  assert.equal(shell.lastElementChild, aside);
  assert.deepEqual([aside.getAttribute("role"), aside.getAttribute("aria-modal"), aside.getAttribute("tabindex")], ["dialog", "false", "-1"]);
  assert.ok(!s.isOpen() && aside.hasAttribute("inert") && aside.getAttribute("aria-hidden") === "true");
  const waiting = s.panel("Picked") ?? s.root.querySelector(".gz-sheet-slot > .gz-panel")!;
  assert.ok(waiting.classList.contains("gz-collapsed"));
  assert.equal(waiting.parentElement, s.root.querySelector(".gz-flow > .gz-sheet-slot"));

  const [coffee, lunch] = s.rows("Recent");
  click(lunch);
  await settle();
  assert.ok(s.isOpen() && !aside.hasAttribute("inert") && !aside.hasAttribute("aria-hidden"));
  assert.ok(shell.classList.contains("gz-sheet-open"));
  assert.equal(document.activeElement, aside, "the focus moves into the sheet");
  assert.deepEqual([...aside.children].map((c) => c.className), ["gz-sheet-top", "gz-sheet-body"]);
  assert.equal(text(aside.querySelector(".gz-sheet-top .gz-sheet-kicker")), "Recent");
  assert.equal(aside.getAttribute("aria-label"), "Recent");
  const close = aside.querySelector(".gz-sheet-top button.gz-sheet-close")!;
  assert.deepEqual([close.getAttribute("aria-label"), close.getAttribute("title"), icons.get(close)], ["Close", "Close (Esc)", "x"]);
  assert.equal(text(aside.querySelector("h2.gz-sheet-title")), "Lunch");
  // The panel that waited for the pick is in the sheet now, shown, and its slot is empty.
  assert.equal(waiting.parentElement, aside.querySelector(".gz-sheet-body > .gz-sheet-panels"));
  assert.ok(!waiting.classList.contains("gz-collapsed"));
  assert.equal(text(waiting.querySelector(".gz-text")), "Picked 7");
  assert.equal(s.root.querySelector(".gz-sheet-slot")!.children.length, 0);
  assert.ok(lunch.classList.contains("gz-selected"));

  // Another row switches what the one sheet shows.
  click(coffee);
  await settle();
  assert.equal(s.root.querySelectorAll("aside.gz-sheet").length, 1);
  assert.equal(text(aside.querySelector(".gz-sheet-title")), "Coffee");
  assert.equal(text(waiting.querySelector(".gz-text")), "Picked 5");
  assert.deepEqual([coffee, lunch].map((r) => r.classList.contains("gz-selected")), [true, false]);

  // The same row again closes it: the pick is taken back and the panel waits in its slot again.
  click(coffee);
  await settle();
  assert.ok(!s.isOpen() && !shell.classList.contains("gz-sheet-open"));
  assert.equal(waiting.parentElement, s.root.querySelector(".gz-sheet-slot"));
  assert.ok(waiting.classList.contains("gz-collapsed"));
  assert.equal(s.root.querySelectorAll(".gz-selected").length, 0);
  assert.equal(s.app.closeSheet(), false, "nothing is left to close");
});

const DECISIONS = {
  "Decisions/Phone plan.md": { fm: { expect: "Coverage is as good", confidence: 80, made: "2026-10-20", review: "2026-11-15", outcome: "open" } },
  "Decisions/Running.md": { fm: { expect: "Still running in February", confidence: 60, made: "2026-11-09", review: "2027-02-09", outcome: "open" } },
};
const TIMELINE = {
  view: "timeline", title: "Still waiting", source: "notes", from: "Decisions", where: { outcome: "open" }, start: "made", end: "review",
  detail: "I expected: {expect} ({confidence}% sure).",
};

test("a detail is the sheet's line, and nothing is drawn under the rows; a note's record shows its fields and Open", async () => {
  const s = setup({ [APP]: { fm: { app: "x", panels: [TIMELINE] } }, ...structuredClone(DECISIONS) });
  await settle();
  const timeline = s.panel("Still waiting")!;
  click(timeline.querySelector(".gz-tl-bar")!);
  await settle();
  const aside = s.sheet()!;
  assert.ok(s.isOpen());
  assert.equal(s.root.querySelector(".gz-detail"), null);
  assert.equal(text(aside.querySelector(".gz-sheet-kicker")), "Still waiting");
  assert.equal(text(aside.querySelector(".gz-sheet-title")), "Phone plan");
  assert.equal(text(aside.querySelector(".gz-sheet-title + .gz-sheet-line")), "I expected: Coverage is as good (80% sure).");
  // A timeline's record: the note's fields in order, without its file details.
  const fields = [...aside.querySelectorAll(".gz-sheet-fields > .gz-sheet-field")].map((f) => [text(f.querySelector("span.gz-sheet-label")), text(f.querySelector(".gz-sheet-value"))]);
  assert.deepEqual(fields, [["expect", "Coverage is as good"], ["confidence", "80"], ["made", "2026-10-20"], ["review", "2026-11-15"], ["outcome", "open"], ["name", "Phone plan"]]);
  const actions = aside.querySelector(".gz-sheet-body > .gz-sheet-actions")!;
  assert.equal(actions.previousElementSibling, aside.querySelector(".gz-sheet-panels"), "the actions come last");
  assert.deepEqual([...actions.children].map((a) => text(a)), ["Open"]);
  click(actions.querySelector("a")!);
  assert.deepEqual(s.opened, ["Decisions/Phone plan.md"]);
});

test("the sheet follows its row when the data changes, and closes when the row isn't shown any more", async () => {
  const s = setup({ [APP]: { fm: { app: "x", panels: [TIMELINE] } }, ...structuredClone(DECISIONS) });
  await settle();
  click(s.panel("Still waiting")!.querySelector(".gz-tl-bar")!);
  await settle();
  const title = s.sheet()!.querySelector(".gz-sheet-title");
  await s.edit("Decisions/Phone plan.md", (fm) => { fm.expect = "Coverage is fine at home"; });
  assert.equal(s.sheet()!.querySelector(".gz-sheet-title"), title, "shown again in place");
  assert.match(text(s.sheet()!.querySelector(".gz-sheet-line")), /Coverage is fine at home/);
  // Decided, it drops out of the timeline, and the sheet goes with it.
  await s.edit("Decisions/Phone plan.md", (fm) => { fm.outcome = "right"; });
  assert.ok(!s.isOpen());
  assert.equal(s.root.querySelectorAll(".gz-tl-bar").length, 1);
  assert.equal(s.root.querySelectorAll(".gz-selected").length, 0);
});

const CHOICES = {
  app: "x",
  data: { spend: { source: "spend", fields: { amount: "number", category: ["food", "rent"], note: "text" } } },
  panels: [{ view: "table", title: "Recent", source: "spend", columns: ["at", "amount", "category", "note"], labels: { at: "When" }, edit: ["category", "note"] }],
};

test("a table row with neither select nor detail opens in the sheet with its columns as fields; an edited one writes the row", async () => {
  const s = setup({ [APP]: { fm: CHOICES }, [DATA]: { fm: { spend: [{ at: "2026-11-17", amount: 5, category: "food", note: "Coffee" }, { at: "2026-11-18", amount: 700, category: "food", note: "Rent" }] } } });
  await settle();
  const [, rent] = s.rows("Recent");
  assert.ok(rent.classList.contains("gz-selectable"));
  click(rent);
  await settle();
  const aside = s.sheet()!;
  assert.ok(s.isOpen());
  assert.equal(text(aside.querySelector(".gz-sheet-kicker")), "Recent");
  assert.equal(text(aside.querySelector(".gz-sheet-title")), "Rent", "its first field of free text: not a date, nor one of a field's choices");
  assert.equal(aside.querySelector(".gz-sheet-line"), null, "nothing more to say");
  assert.deepEqual([...aside.querySelectorAll(".gz-sheet-actions > *")].map(text), ["Delete"], "a row of the app's own list can be deleted; no other action");
  const fields = [...aside.querySelectorAll(".gz-sheet-field")];
  assert.deepEqual(fields.map((f) => text(f.querySelector(".gz-sheet-label"))), ["When", "amount", "category", "note"]);
  // Its own list's row moves in time: When is a date and time to change.
  assert.equal((fields[0].querySelector("input[type=datetime-local]") as HTMLInputElement | null)?.value, "2026-11-18T00:00");
  assert.equal(text(fields[1].querySelector(".gz-sheet-value")), "700");
  // The edited fields are the controls the table's cells are.
  const category = fields[2].querySelector("select.gz-edit") as HTMLSelectElement;
  const note = fields[3].querySelector("input.gz-edit") as HTMLInputElement;
  assert.deepEqual([...category.querySelectorAll("option")].map((o) => o.textContent), ["food", "rent"]);
  assert.equal(note.value, "Rent");
  for (const o of category.querySelectorAll("option")) o.toggleAttribute("selected", o.textContent === "rent");
  change(category);
  await settle();
  assert.deepEqual((listsIn(s.f.files.get(DATA)!.fm)!.spend as Record<string, unknown>[]).map((r) => r.category), ["food", "rent"]);
  // The sheet shows the new value in place, as does the table.
  assert.equal(s.sheet()!.querySelector(".gz-sheet-field select"), category);
  assert.equal(text(s.sheet()!.querySelector(".gz-sheet-title")), "Rent");
  assert.equal((s.rows("Recent")[1].querySelector("select") as HTMLSelectElement).value, "1");
  note.focus();
  note.value = "Rent for December";
  change(note);
  await settle();
  assert.equal((listsIn(s.f.files.get(DATA)!.fm)!.spend as Record<string, unknown>[])[1].note, "Rent for December");
  assert.equal(document.activeElement, note, "the field keeps the focus");
  assert.equal(text(s.sheet()!.querySelector(".gz-sheet-title")), "Rent for December", "the title follows the row");
});

test("a record's row actions and Open are the sheet's last part", async () => {
  const s = setup({
    [APP]: { fm: { app: "x", panels: [{ view: "list", title: "Inbox", source: "notes", from: "Decisions", item: "{name}", action: "Done", notify: "Done with {name}" }] } },
    ...structuredClone(DECISIONS),
  });
  await settle();
  const running = [...s.panel("Inbox")!.querySelectorAll("li")].find((li) => text(li).startsWith("Running"))!;
  click(running);
  await settle();
  const aside = s.sheet()!;
  assert.equal(text(aside.querySelector(".gz-sheet-title")), "Running", "a list names it as its item does");
  const actions = aside.querySelector(".gz-sheet-actions")!;
  assert.deepEqual([...actions.children].map((a) => `${a.tagName.toLowerCase()} ${text(a)}`), ["button Done", "a Open"]);
  click(actions.querySelector("button")!);
  await settle();
  assert.deepEqual(s.notices, [], "said under the list, not as a notice");
  assert.equal(text(s.panel("Inbox")!.nextElementSibling?.querySelector(".gz-notice-text")), "Done with Running");
  click(actions.querySelector("a")!);
  assert.deepEqual(s.opened, ["Decisions/Running.md"]);
});

test("the close button and Escape close the sheet, take the pick back and give the focus back to what was picked", async () => {
  const s = setup({ [APP]: { fm: { app: "x", panels: [RECENT, PICKED] } }, [DATA]: { fm: SPEND } });
  await settle();
  const coffee = s.rows("Recent")[0] as HTMLElement;
  coffee.focus();
  key(coffee, "Enter");
  await settle();
  assert.ok(s.isOpen());
  assert.equal(document.activeElement, s.sheet());
  click(s.sheet()!.querySelector(".gz-sheet-close")!);
  await settle();
  assert.ok(!s.isOpen());
  assert.equal(document.activeElement, coffee);
  assert.ok(!coffee.classList.contains("gz-selected"));
  assert.ok(s.panel("Picked") === undefined && s.root.querySelector(".gz-sheet-slot > .gz-panel")!.classList.contains("gz-collapsed"), "the pick is taken back");

  // Escape in the app's tab asks the controller to close it, before anything else Escape does.
  click(coffee);
  await settle();
  assert.ok(s.isOpen());
  assert.equal(s.app.closeSheet(), true);
  assert.ok(!s.isOpen());
  assert.equal(document.activeElement, coffee);
  assert.equal(s.root.querySelectorAll(".gz-selected").length, 0);
  assert.equal(s.app.closeSheet(), false);
  // Picking the row again opens it afresh.
  click(coffee);
  await settle();
  assert.ok(s.isOpen() && coffee.classList.contains("gz-selected"));
});

test("a click on an edit cell, a link or a button in a row is that control's, and doesn't open the sheet", async () => {
  const s = setup({
    [APP]: { fm: { app: "x", panels: [{ view: "table", title: "Shelf", source: "notes", from: "Decisions", columns: ["name", "outcome"], edit: ["outcome"], action: "Mark", notify: "Marked" }] } },
    ...structuredClone(DECISIONS),
  });
  await settle();
  const [row] = s.rows("Shelf");
  click(row.querySelector("input.gz-edit")!);
  click(row.querySelector("a")!);
  click(row.querySelector("button.gz-row-action")!);
  await settle();
  assert.ok(!s.isOpen());
  assert.deepEqual(s.opened, ["Decisions/Phone plan.md"]);
  click(row.querySelector("td:nth-child(2)")!);
  await settle();
  assert.ok(s.isOpen());
});

test("a board's card opens with its fields, and the field its cards move between is edited there", async () => {
  const s = setup({
    [APP]: { fm: { app: "x", data: { projects: { source: "notes", from: "Projects", fields: { status: ["idea", "doing", "done"] } } }, panels: [{ view: "board", title: "Projects", source: "projects", group: "status", item: "{name} · {area}" }] } },
    "Projects/Garden.md": { fm: { status: "doing", area: "home" } },
  });
  await settle();
  click(s.root.querySelector(".gz-board-card")!);
  await settle();
  const aside = s.sheet()!;
  assert.equal(text(aside.querySelector(".gz-sheet-title")), "Garden", "the card's name, before its first \" · \"");
  const fields = [...aside.querySelectorAll(".gz-sheet-field")];
  assert.deepEqual(fields.map((f) => text(f.querySelector(".gz-sheet-label"))), ["status", "area", "name"]);
  const status = fields[0].querySelector("select.gz-edit") as HTMLSelectElement;
  for (const o of status.querySelectorAll("option")) o.toggleAttribute("selected", o.textContent === "done");
  change(status);
  await settle();
  assert.equal(s.f.files.get("Projects/Garden.md")!.fm!.status, "done");
  assert.ok(s.isOpen(), "the card moved columns, and the sheet still shows it");
  assert.ok(s.root.querySelector(".gz-board-done .gz-board-card.gz-selected"));
});

test("a day opens through select: its date as the title, its value as the line; without select a day opens too, with only the rows behind it", async () => {
  const doses = { doses: [{ at: "2026-11-17T09:00" }, { at: "2026-11-17T21:00" }, { at: "2026-11-18T08:30" }] };
  const s = setup({
    [APP]: { fm: { app: "x", panels: [
      { view: "calendar", title: "My year", source: "doses", group: "at", select: "day" },
      { view: "list", title: "Doses on the day I pick", source: "doses", where: { at: "$day.at" }, item: "{at}", format: { at: "time" } },
      { view: "calendar", title: "Plain", source: "doses", group: "at" },
    ] } },
    [DATA]: { fm: doses },
  });
  await settle();
  const plain = s.panel("Plain")!;
  click(plain.querySelector('.gz-cal-day[data-date="2026-11-17"]')!);
  await settle();
  assert.ok(s.isOpen());
  assert.equal(text(s.sheet()!.querySelector(".gz-sheet-kicker")), "Plain");
  assert.equal(s.sheet()!.querySelectorAll(".gz-sheet-rows .gz-explain-row").length, 2);
  assert.equal(s.sheet()!.querySelector(".gz-sheet-panels")!.children.length, 0, "no selection to read, so no panel that reads one");

  click(s.panel("My year")!.querySelector('.gz-cal-day[data-date="2026-11-17"]')!);
  await settle();
  const aside = s.sheet()!;
  assert.equal(text(aside.querySelector(".gz-sheet-kicker")), "My year");
  assert.equal(text(aside.querySelector(".gz-sheet-title")), new Date(2026, 10, 17).toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric" }));
  assert.equal(text(aside.querySelector(".gz-sheet-line")), "2 entries");
  assert.equal(aside.querySelector(".gz-sheet-fields, .gz-sheet-actions"), null, "a day has no fields of its own");
  const list = s.panel("Doses on the day I pick")!;
  assert.equal(list.parentElement, aside.querySelector(".gz-sheet-panels"));
  assert.deepEqual([...list.querySelectorAll("li:not(.gz-ledger-group)")].map(text), [new Date(2026, 10, 17, 9).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }), new Date(2026, 10, 17, 21).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })]);
});

test("a panel in the sheet keeps its own picks: its detail is drawn under its rows, and a plain record in it opens nothing", async () => {
  const s = setup({
    [APP]: { fm: { app: "x", panels: [
      RECENT,
      { view: "list", title: "Same day", source: "spend", where: { at: "$pick.at" }, item: "{note}", detail: "{note}: {amount}" },
      { view: "list", title: "Same amount", source: "spend", where: { amount: "$pick.amount" }, item: "{note}" },
    ] } },
    [DATA]: { fm: SPEND },
  });
  await settle();
  click(s.rows("Recent")[0]);
  await settle();
  const aside = s.sheet()!;
  const sameDay = s.panel("Same day")!, sameAmount = s.panel("Same amount")!;
  assert.deepEqual([sameDay, sameAmount].map((p) => p.parentElement), [aside.querySelector(".gz-sheet-panels"), aside.querySelector(".gz-sheet-panels")]);
  assert.equal(sameAmount.querySelector(".gz-selectable"), null);
  click(sameDay.querySelector("li.gz-selectable")!);
  await settle();
  assert.equal(text(sameDay.querySelector(".gz-detail-text")), "Coffee: 5");
  assert.equal(text(aside.querySelector(".gz-sheet-title")), "Coffee", "the sheet still shows the row picked in Recent");
  assert.ok(s.isOpen());
});

test("a panel in the sheet is drawn at the sheet's width, and again when the app narrows to a bottom sheet", async () => {
  const s = setup({
    [APP]: { fm: { app: "x", panels: [RECENT, { view: "line", title: "That day", source: "spend", where: { at: "$pick.at" }, x: "at", y: "amount" }] } },
    [DATA]: { fm: SPEND },
  });
  await settle();
  const viewBox = () => s.panel("That day")?.querySelector(".gz-chart-svg")?.getAttribute("viewBox");
  click(s.rows("Recent")[0]);
  await settle();
  assert.equal(viewBox(), "0 0 331 220", "380 px less its border and padding");
  const shell = s.root.querySelector(".gizmo")!;
  await s.widen(500);
  assert.ok(shell.classList.contains("gz-narrow") && s.root.querySelector(".gizmo.gz-narrow > aside.gz-sheet.is-open"), "under 600 px it is the bottom sheet");
  assert.equal(viewBox(), "0 0 452 220", "as wide as the app, less its padding");
  await s.widen(900);
  assert.ok(!shell.classList.contains("gz-narrow"));
  assert.equal(viewBox(), "0 0 331 220");
});

test("the sheet keeps its panels when the app is drawn again, and closes when the panel it opened from goes", async () => {
  const s = setup({ [APP]: { fm: { app: "x", panels: [RECENT, PICKED] } }, [DATA]: { fm: SPEND } });
  await settle();
  click(s.rows("Recent")[1]);
  await settle();
  await s.edit(APP, (fm) => { fm.description = "Changed"; (fm.panels as unknown[]).push({ view: "countdown", to: "2027-01-01" }); });
  assert.ok(s.isOpen());
  assert.equal(text(s.sheet()!.querySelector(".gz-sheet-panels .gz-text")), "Picked 7");
  assert.equal(s.root.querySelector(".gz-sheet-slot")!.children.length, 0);
  await s.edit(APP, (fm) => { fm.panels = [PICKED, { view: "countdown", to: "2027-01-01" }]; });
  assert.ok(!s.isOpen());
  assert.equal(s.sheet()!.querySelector(".gz-sheet-panels")!.children.length, 0);
});

test("in the past the table and the sheet show what they would edit as text, with no controls or actions", async () => {
  const t0 = new Date(2026, 10, 18, 12).getTime();
  const app = { ...CHOICES, panels: [{ ...CHOICES.panels[0], action: "Again", save: "spend" }] };
  const s = setup({ [APP]: { fm: app }, [DATA]: { fm: { spend: [{ at: "2026-11-17", amount: 5, category: "food", note: "Coffee" }] } } }, { env: (env) => pastEnv(env, t0) });
  await settle();
  const [row] = s.rows("Recent");
  assert.equal(row.querySelectorAll("input, select, button").length, 0);
  assert.deepEqual([...row.querySelectorAll("td")].map(text).slice(1, 4), ["5", "food", "Coffee"]);
  click(row);
  await settle();
  const sheet = s.sheet()!;
  assert.ok(s.isOpen());
  assert.equal(sheet.querySelectorAll(".gz-sheet-field input, .gz-sheet-field select, .gz-row-action").length, 0);
  assert.match(text(sheet), /food/);
  assert.equal((listsIn(s.f.files.get(DATA)!.fm)!.spend as Record<string, unknown>[])[0].category, "food");
});

test("on the grid nothing changes: no sheet, the detail under the rows, a waiting panel says what to pick, and a plain row picks nothing", async () => {
  const s = setup({
    [APP]: { fm: { app: "x", layout: "grid", panels: [RECENT, PICKED, { ...TIMELINE }, { view: "table", title: "Plain", source: "spend", columns: ["at", "amount"] }] } },
    [DATA]: { fm: SPEND }, ...structuredClone(DECISIONS),
  });
  await settle();
  assert.equal(s.sheet(), null);
  assert.equal(text(s.root.querySelector(".gz-view-text .gz-waiting")), "Pick a row in “Recent”");
  assert.equal(s.panel("Plain")!.querySelector(".gz-selectable"), null);
  click(s.rows("Recent")[1]);
  click(s.panel("Still waiting")!.querySelector(".gz-tl-bar")!);
  await settle();
  assert.equal(text(s.root.querySelector(".gz-view-text .gz-text")), "Picked 7");
  assert.match(text(s.panel("Still waiting")!.querySelector(".gz-detail")), /Coverage is as good/);
  assert.equal(s.root.querySelector(".gz-sheet-open, .gz-sheet"), null);
});

test("hosted, nothing changes: the detail stays under the rows and a waiting panel shows in its slot once picked", async () => {
  const definition = { app: "", panels: [RECENT, PICKED, { view: "table", title: "Plain", source: "spend", columns: ["at", "amount"], detail: "Spent {amount}" }] };
  const s = setup({ "Notes/Day.md": { fm: {} }, "Notes/Day data.md": { fm: SPEND } }, {
    hosting: { kind: "embed", grantKey: "Notes/Day.md#k", hostPath: "Notes/Day.md", definition: () => definition },
  });
  await settle();
  assert.equal(s.sheet(), null);
  const slot = s.root.querySelector(".gz-flow > .gz-sheet-slot")!;
  assert.ok(slot.querySelector(".gz-panel")!.classList.contains("gz-collapsed"));
  click(s.rows("Recent")[0]);
  await settle();
  assert.equal(text(slot.querySelector(".gz-text")), "Picked 5");
  click(s.rows("Plain")[1]);
  assert.equal(text(s.panel("Plain")!.querySelector(".gz-detail-text")), "Spent 7");
  assert.equal(s.root.querySelector(".gz-sheet, .gz-sheet-open"), null);
});

test("switching tabs closes the sheet, since what it shows was picked in the tab being left", async () => {
  const s = setup({
    [APP]: { fm: { app: "x", panels: [{ ...RECENT, select: undefined, tab: "Spend" }, { view: "countdown", title: "Trip", to: "2027-01-01", tab: "Later" }] } },
    [DATA]: { fm: SPEND },
  });
  await settle();
  click(s.rows("Recent")[0]);
  await settle();
  assert.ok(s.isOpen());
  const [spend, later] = [...s.root.querySelectorAll("button.gz-tab")] as HTMLButtonElement[];
  spend.click();
  assert.ok(s.isOpen(), "the open tab again changes nothing");
  later.click();
  assert.ok(!s.isOpen());
});

// ---- Pages of the app's own: Explain and History open in the sheet, in place of a pick ----------

const TOTAL = { view: "number", title: "Spent", source: "spend", field: "amount", agg: "sum" };

test("a figure's Explain opens as a page of the sheet in the app's own tab; closing it gives the focus back", async () => {
  const opened: unknown[] = [];
  const s = setup({ [APP]: { fm: { app: "x", panels: [TOTAL, RECENT, PICKED] } }, [DATA]: { fm: SPEND } }, { env: (env) => ({ ...env, explain: (src) => { opened.push(src); } }) });
  await settle();
  const figure = s.root.querySelector(".gz-explainable") as HTMLElement;
  figure.focus();
  assert.ok(s.app.explainFirst());
  await settle();
  assert.equal(opened.length, 0, "no window in the app's own tab");
  assert.ok(s.isOpen());
  assert.equal(s.app.page, "explain");
  const aside = s.sheet()!;
  assert.equal(text(aside.querySelector(".gz-sheet-kicker")), "Spent");
  assert.equal(text(aside.querySelector(".gz-sheet-page > h2.gz-sheet-title")), "Where this figure comes from");
  assert.ok(aside.querySelector(".gz-sheet-page .gz-explain .gz-explain-how"));
  assert.equal((aside.querySelector(".gz-sheet-panels") as HTMLElement).hidden, true, "no pick, so no panel that reads one");
  assert.ok(s.app.closeSheet());
  assert.ok(!s.isOpen());
  assert.equal(s.app.page, undefined);
  assert.equal(document.activeElement === figure, true, "the focus goes back to the figure");
  assert.equal(s.app.closeSheet(), false, "nothing left to close");
});

test("a block of the app opens Explain in a window, as before", async () => {
  const opened: unknown[] = [];
  const fm = { app: "x", panels: [TOTAL] };
  const s = setup({ [APP]: { fm }, [DATA]: { fm: SPEND }, "Daily.md": { fm: {} } }, {
    hosting: { kind: "embed", grantKey: "Daily.md#gizmo", hostPath: "Daily.md", definition: () => fm } as Hosting,
    env: (env) => ({ ...env, explain: (src) => { opened.push(src); } }),
  });
  await settle();
  assert.ok(s.app.explainFirst());
  assert.equal(opened.length, 1);
  assert.equal(s.app.page, undefined);
});

test("a pick made while a page shows takes its place, with the panels that read it", async () => {
  const s = setup({ [APP]: { fm: { app: "x", panels: [RECENT, PICKED] } }, [DATA]: { fm: SPEND } });
  await settle();
  assert.ok(s.app.openPage("history", "History", (el) => { el.createDiv({ cls: "gz-test-page", text: "What W did" }); }));
  assert.equal(s.app.page, "history");
  assert.equal(text(s.sheet()!.querySelector(".gz-sheet-kicker")), "History");
  const lunch = s.rows("Recent").find((r) => text(r).includes("Lunch"))!;
  click(lunch);
  await settle();
  assert.equal(s.app.page, undefined);
  assert.equal(s.sheet()!.querySelector(".gz-test-page"), null);
  assert.equal(text(s.sheet()!.querySelector(".gz-sheet-title")), "Lunch");
  assert.equal((s.sheet()!.querySelector(".gz-sheet-panels") as HTMLElement).hidden, false);
  assert.equal(text(s.panel("Picked")?.querySelector(".gz-text")), "Picked 7");
  // And a page opened over a pick takes the pick back.
  assert.ok(s.app.openPage("history", "History", (el) => { el.createDiv({ cls: "gz-test-page" }); }));
  assert.ok(!lunch.classList.contains("gz-selected"));
  assert.ok(s.sheet()!.querySelector(".gz-test-page"));
});

test("↓ and ↑ on the sheet pick the next and the last row of the panel it was picked in, and the sheet follows", async () => {
  const s = setup({ [APP]: { fm: { app: "x", panels: [RECENT, PICKED] } }, [DATA]: { fm: SPEND } });
  await settle();
  const [first, second] = s.rows("Recent");
  click(first);
  await settle();
  const title = () => text(s.sheet()!.querySelector(".gz-sheet-title"));
  const before = title();
  key(s.sheet()!, "ArrowDown");
  await settle();
  assert.ok(second.classList.contains("gz-selected"));
  assert.notEqual(title(), before);
  assert.equal(document.activeElement === s.sheet(), true, "the keys stay with the sheet");
  key(s.sheet()!, "ArrowDown");
  await settle();
  assert.ok(second.classList.contains("gz-selected"), "the last row stays");
  key(s.sheet()!, "ArrowUp");
  await settle();
  assert.equal(title(), before);
  assert.ok(first.classList.contains("gz-selected"));
});

// ---- The rows behind a bar, a day or a slice ---------------------------------------------------

const WEEKS = { spend: [
  { at: "2026-11-10T09:00", amount: 20, category: "home", note: "Books" },
  { at: "2026-11-16T09:00", amount: 5, category: "food", note: "Coffee" },
  { at: "2026-11-17T12:00", amount: 40, category: "food", note: "Dinner" },
  { at: "2026-11-18T08:00", amount: 7, category: "food", note: "Lunch" },
] };
const WEEKLY = { view: "bar", title: "Each week", source: "spend", group: "at", per: "week", y: "amount", agg: "sum", format: "$0,0.00" };
const rowsBehind = (el: Element) => [...el.querySelectorAll(".gz-sheet-rows .gz-explain-row")];
const adds = (el: Element) => rowsBehind(el).map((r) => text(r.querySelector(".gz-explain-adds")));

test("a bar with neither select nor detail opens the sheet with the rows behind it, largest first, each with what it adds and Delete", async () => {
  const s = setup({ [APP]: { fm: { app: "x", panels: [WEEKLY] } }, [DATA]: { fm: structuredClone(WEEKS) } });
  await settle();
  const bars = () => [...s.panel("Each week")!.querySelectorAll(".gz-bar")];
  assert.equal(bars().length, 2);
  click(bars()[1]);
  await settle();
  const aside = s.sheet()!;
  assert.ok(s.isOpen());
  assert.equal(text(aside.querySelector(".gz-sheet-title")), "Week of Nov 16");
  assert.equal(text(aside.querySelector(".gz-sheet-line")), "$52.00");
  assert.equal(text(aside.querySelector(".gz-sheet-rows .gz-explain-how")), "The sum of amount over 3 rows.");
  assert.deepEqual(adds(aside), ["$40.00", "$7.00", "$5.00"]);
  const lines = rowsBehind(aside);
  assert.match(text(lines[0].querySelector(".gz-explain-what")), /^Nov 17, 12:00 · food · Dinner/);
  assert.deepEqual(lines.map((r) => text(r.querySelector("button"))), ["Delete", "Delete", "Delete"]);

  click(lines[1].querySelector("button")!);
  await settle();
  assert.deepEqual((listsIn(s.f.files.get(DATA)!.fm)!.spend as Record<string, unknown>[]).map((r) => r.note), ["Books", "Coffee", "Dinner"]);
  assert.ok(s.isOpen(), "the sheet stays on the bar");
  assert.equal(text(aside.querySelector(".gz-sheet-line")), "$45.00");
  assert.deepEqual(adds(aside), ["$40.00", "$5.00"]);
  assert.equal(document.activeElement, aside, "the focus goes to the sheet, for its keys");
  assert.match(text(s.panel("Each week")!.parentElement), /Deleted \$7\.00 · food · Lunch/);

  // ↑ walks to the bar before, as it walks rows.
  key(aside, "ArrowUp");
  await settle();
  assert.equal(text(aside.querySelector(".gz-sheet-title")), "Week of Nov 9");
  assert.deepEqual(adds(aside), ["$20.00"]);
  assert.ok(bars()[0].classList.contains("gz-selected"));
});

test("a bar of an agg set names each figure in the sheet; a bar compared with the window before gives both, and only this window's rows", async () => {
  const s = setup({
    [APP]: { fm: { app: "x", panels: [
      { view: "bar", title: "Spread", source: "spend", group: "category", agg: { least: "min amount", most: "max amount" }, format: "$0,0.00" },
      { view: "bar", title: "This week", source: "spend", where: { at: "this week" }, group: "category", y: "amount", agg: "sum", compare: "previous", format: "$0,0.00" },
    ] } },
    [DATA]: { fm: { spend: [...structuredClone(WEEKS.spend), { at: "2026-11-11T08:00", amount: 12, category: "food", note: "Tea" }] } },
  });
  await settle();
  const food = (title: string) => [...s.panel(title)!.querySelectorAll(".gz-bar")].find((b) => /^food/.test(b.getAttribute("aria-label") ?? ""))!;
  click(food("Spread"));
  await settle();
  const aside = s.sheet()!;
  assert.equal(text(aside.querySelector(".gz-sheet-line")), "least $5.00 · most $40.00");
  assert.equal(text(aside.querySelector(".gz-sheet-rows .gz-explain-how")), "Least is the least amount and most the most amount, over 4 rows.");
  assert.equal(rowsBehind(aside).length, 4);

  // This week opens Monday Nov 16, against Nov 9 to Wednesday Nov 11 noon, when food was the tea.
  assert.equal(food("This week").getAttribute("aria-label"), "food: $52.00, before $12.00");
  click(food("This week"));
  await settle();
  assert.equal(text(aside.querySelector(".gz-sheet-line")), "amount $52.00 · before $12.00");
  assert.deepEqual(adds(aside), ["$40.00", "$7.00", "$5.00"]);
});

test("a day and a slice open with their rows too; ↓ walks the days, and a slice picked by the pointer walks as its legend entry", async () => {
  const s = setup({
    [APP]: { fm: { app: "x", panels: [
      { view: "calendar", title: "Days", source: "spend", group: "at" },
      { view: "pie", title: "By category", source: "spend", group: "category", y: "amount", agg: "sum" },
    ] } },
    [DATA]: { fm: structuredClone(WEEKS) },
  });
  await settle();
  click(s.panel("Days")!.querySelector('.gz-cal-day[data-date="2026-11-16"]')!);
  await settle();
  const aside = s.sheet()!;
  assert.equal(text(aside.querySelector(".gz-sheet-line")), "1 entry");
  assert.match(text(rowsBehind(aside)[0]), /Coffee/);
  key(aside, "ArrowDown");
  await settle();
  assert.equal(text(aside.querySelector(".gz-sheet-title")), new Date(2026, 10, 17).toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric" }));
  assert.match(text(rowsBehind(aside)[0]), /Dinner/);
  key(aside, "ArrowDown");
  await settle();
  key(aside, "ArrowDown");
  await settle();
  assert.equal(text(aside.querySelector(".gz-sheet-rows .gz-explain-how")), "No rows.", "Nov 19 has nothing");

  const pie = s.panel("By category")!;
  click(pie.querySelector(".gz-slice")!);
  await settle();
  assert.equal(text(aside.querySelector(".gz-sheet-title")), "food");
  assert.deepEqual(adds(aside), ["40", "7", "5"]);
  key(aside, "ArrowDown");
  await settle();
  assert.equal(text(aside.querySelector(".gz-sheet-title")), "home");
  assert.equal(pie.querySelectorAll(".gz-pie-legend .gz-selected").length, 1);
});

test("a bar with select keeps its panels in the sheet, with the rows behind it below them", async () => {
  const s = setup({
    [APP]: { fm: { app: "x", panels: [
      { view: "bar", title: "By category", source: "spend", group: "category", y: "amount", agg: "sum", select: "kind" },
      { view: "text", title: "Kind", text: "Picked $kind.category" },
    ] } },
    [DATA]: { fm: structuredClone(WEEKS) },
  });
  await settle();
  click(s.panel("By category")!.querySelector(".gz-bar")!);
  await settle();
  const body = s.sheet()!.querySelector(".gz-sheet-body")!;
  const parts = [...body.children].map((c) => c.className);
  assert.ok(parts.indexOf("gz-sheet-panels") < parts.indexOf("gizmo gz-explain gz-sheet-rows"), "the rows come after the panels that read the pick");
  assert.equal(text(body.querySelector(".gz-sheet-panels .gz-text")), "Picked food");
  assert.equal(rowsBehind(body).length, 3);
});

test("in the past the rows behind a bar show, but none can be deleted", async () => {
  const t0 = new Date(2026, 10, 18, 12).getTime();
  const s = setup({ [APP]: { fm: { app: "x", panels: [WEEKLY] } }, [DATA]: { fm: structuredClone(WEEKS) } }, { env: (env) => pastEnv(env, t0) });
  await settle();
  click(s.panel("Each week")!.querySelectorAll(".gz-bar")[1]);
  await settle();
  assert.ok(s.isOpen());
  assert.equal(rowsBehind(s.sheet()!).length, 3);
  assert.equal(s.sheet()!.querySelectorAll(".gz-sheet-rows .gz-explain-row button").length, 0);
});

test("= on a bar of two fields opens nothing, in the sheet or in focus: it has no one figure, and is no other figure's", async () => {
  const opened: unknown[] = [];
  const TWO = { view: "bar", title: "Amount and tip", source: "spend", group: "at", per: "week", y: ["amount", "tip"], agg: "avg" };
  const data = { spend: WEEKS.spend.map((r) => ({ ...r, tip: 1 })) };
  const s = setup({ [APP]: { fm: { app: "x", panels: [TOTAL, TWO] } }, [DATA]: { fm: data } }, { env: (env) => ({ ...env, explain: (src) => { opened.push(src); } }) });
  await settle();
  const bar = s.panel("Amount and tip")!.querySelectorAll(".gz-bar")[1];
  click(bar);
  await settle();
  assert.equal(document.activeElement, s.sheet());
  s.app.explainFirst();
  await settle();
  assert.notEqual(s.app.page, "explain");
  assert.ok(s.app.closeSheet());
  assert.equal(document.activeElement, bar);
  s.app.explainFirst();
  await settle();
  assert.ok(!s.isOpen());
  assert.equal(opened.length, 0);
});

test("the rows behind a bar say its fields as the panel does: by their labels, in its unit, and a value that rounds to 0 with no sign", async () => {
  const TEMPS = { view: "bar", title: "High and low", source: "days", group: "at", per: "month", y: ["max", "min"], agg: "avg", unit: "°C", decimals: 0, labels: { max: "High", min: "Low" } };
  const SPENT = { ...WEEKLY, format: undefined, unit: "USD", labels: { amount: "Spent" } };
  const data = { days: [{ at: "2026-11-09", max: 11, min: -0.3 }, { at: "2026-11-10", max: 9.6, min: 1 }], spend: WEEKS.spend };
  const s = setup({ [APP]: { fm: { app: "x", panels: [TEMPS, SPENT] } }, [DATA]: { fm: data } });
  await settle();
  click(s.panel("High and low")!.querySelector(".gz-bar")!);
  await settle();
  const aside = s.sheet()!;
  assert.equal(text(aside.querySelector(".gz-sheet-rows .gz-explain-how")), "The average of each of High and Low, over 2 rows.");
  assert.deepEqual(rowsBehind(aside).map((r) => text(r.querySelector(".gz-explain-what"))), ["Nov 9 · High 11 °C · Low 0 °C", "Nov 10 · High 10 °C · Low 1 °C"]);
  assert.equal(aside.querySelectorAll(".gz-sheet-rows .gz-explain-adds").length, 0, "no empty column to take the room its words need");
  assert.ok(rowsBehind(aside).every((r) => r.classList.contains("gz-explain-each")));
  click(s.panel("Each week")!.querySelectorAll(".gz-bar")[1]);
  await settle();
  assert.equal(text(aside.querySelector(".gz-sheet-rows .gz-explain-how")), "The sum of Spent over 3 rows.");
  assert.deepEqual(adds(aside), ["40 USD", "7 USD", "5 USD"]);
});

test("rows from the web show behind a bar with no Delete; a bar of rows that came grouped opens nothing", async () => {
  const s = setup({
    [APP]: { fm: { app: "x", panels: [
      { view: "bar", title: "Web", source: "https://api.example.com/spend", group: "at", per: "week", y: "amount", agg: "sum" },
      { view: "bar", title: "Totals", source: "https://api.example.com/weekly", x: "week", y: "total" },
    ] } },
  }, {
    env: (env) => {
      env.data.host.fetch = async (url) => ({
        status: 200, contentType: "application/json",
        text: JSON.stringify(url.endsWith("/weekly") ? [{ week: "2026-11-09", total: 312 }] : WEEKS.spend),
      });
      return env;
    },
  });
  await settle();
  assert.equal(s.panel("Totals")!.querySelector(".gz-selectable"), null);
  click(s.panel("Web")!.querySelectorAll(".gz-bar")[1]);
  await settle();
  assert.equal(rowsBehind(s.sheet()!).length, 3);
  assert.equal(s.sheet()!.querySelectorAll(".gz-sheet-rows .gz-explain-row button").length, 0);
});

test("= on a picked bar explains it in the sheet: its figure, its rows and what moved it since", async () => {
  const opened: unknown[] = [];
  const s = setup({ [APP]: { fm: { app: "x", panels: [TOTAL, WEEKLY] } }, [DATA]: { fm: structuredClone(WEEKS) } }, { env: (env) => ({ ...env, explain: (src) => { opened.push(src); } }) });
  await settle();
  const bar = s.panel("Each week")!.querySelectorAll(".gz-bar")[1];
  click(bar);
  await settle();
  assert.ok(s.sheet()!.querySelector(".gz-sheet-rows button[aria-haspopup]"), "Explain is offered for the bar");
  assert.equal(document.activeElement, s.sheet());
  assert.ok(s.app.explainFirst());
  await settle();
  assert.equal(opened.length, 0, "no window in the app's own tab");
  assert.equal(s.app.page, "explain");
  const page = s.sheet()!.querySelector(".gz-sheet-page")!;
  assert.equal(text(s.sheet()!.querySelector(".gz-sheet-kicker")), "Each week");
  assert.equal(text(page.querySelector(".gz-explain-head .gz-eyebrow")), "Week of Nov 16");
  assert.equal(text(page.querySelector(".gz-explain-head .gz-big")), "$52.00");
  assert.equal(page.querySelectorAll(".gz-explain-row").length, 3);
  assert.ok(page.querySelector(".gz-explain-since .gz-explain-bar"), "what moved it since can be asked");
  assert.equal(page.querySelector(".gz-explain-pull")!.childElementCount, 0, "a bar has nothing to pull");
  // Closed, the focus is back on the bar, which = explains again; with the focus elsewhere, = is the first figure's.
  assert.ok(s.app.closeSheet());
  assert.equal(document.activeElement, bar);
  assert.ok(s.app.explainFirst());
  await settle();
  assert.equal(text(s.sheet()!.querySelector(".gz-sheet-page .gz-eyebrow")), "Week of Nov 16");
  s.app.closeSheet();
  (document.activeElement as HTMLElement | null)?.blur();
  assert.ok(s.app.explainFirst());
  await settle();
  assert.equal(text(s.sheet()!.querySelector(".gz-sheet-page .gz-eyebrow")), "Spent");
});
