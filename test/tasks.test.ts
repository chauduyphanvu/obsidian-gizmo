import { document } from "./support/dom.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { undoEntry } from "../src/activity.ts";
import { AppController } from "../src/app.ts";
import { DataLayer } from "../src/datalayer.ts";
import { CANT_REPEAT, parseTasks, tickLine } from "../src/sources/tasks.ts";
import { checkPanel, readSpec, type Panel } from "../src/spec.ts";
import { describePermission, editPermissions, permissionsOf } from "../src/permissions.ts";
import { rowKey } from "../src/views/common.ts";
import { editErrors } from "../src/edit.ts";
import { fakeEnv, fakeHost } from "./support/fakes.ts";

const NOW = new Date(2026, 10, 18, 12);
const FILES = { appPath: "Apps/T.md", dataPath: "Apps/T data.md" };
const settle = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 10)); };
const change = (el: Element) => el.dispatchEvent(new window.Event("change", { bubbles: true }));
const lines = (...l: string[]) => l.join("\n");

test("a task is a list item with a checkbox: any indent, bullet or number, any status character", () => {
  const text = lines(
    "- [ ] plain",
    "* [x] star, done",
    "+ [X] plus, done in capitals",
    "1. [ ] numbered",
    "12) [/] numbered with a parenthesis, in progress",
    "    - [-] indented, cancelled",
    "\t- [>] tab-indented, forwarded   ",
    "-  [ ] two spaces after the bullet",
    "- [ ]",
    "- [] no status",
    "-[ ] no space after the bullet",
    "- [ ]no space after the box",
    "- [ab] two characters",
    "Some text - [ ] not at the start",
    "- [ ] ",
  );
  assert.deepEqual(parseTasks(text).map((t) => [t.line, t.status, t.done, t.text]), [
    [0, " ", false, "plain"],
    [1, "x", true, "star, done"],
    [2, "X", true, "plus, done in capitals"],
    [3, " ", false, "numbered"],
    [4, "/", false, "numbered with a parenthesis, in progress"],
    [5, "-", false, "indented, cancelled"],
    [6, ">", false, "tab-indented, forwarded"],
    [7, " ", false, "two spaces after the bullet"],
    [14, " ", false, ""],
  ]);
});

test("lines in the frontmatter or in a code block aren't tasks; line numbers count from the top of the file", () => {
  const text = lines(
    "---",
    "status: active",
    "- [ ] a list in the frontmatter",
    "---",
    "- [ ] first",
    "```md",
    "- [ ] in a code block",
    "```",
    "~~~~",
    "- [ ] in a tilde block",
    "~~~",
    "- [ ] still inside: a shorter fence doesn't close it",
    "~~~~",
    "Inline ```code``` doesn't open a block",
    "  ```",
    "  - [ ] in an indented block",
    "  ```",
    "- [x] last",
  );
  assert.deepEqual(parseTasks(text).map((t) => [t.line, t.text]), [[4, "first"], [17, "last"]]);
  // Without a closing line, the dashes are just a rule and the lines after it count.
  assert.deepEqual(parseTasks(lines("---", "- [ ] after a rule")).map((t) => t.line), [1]);
  assert.deepEqual(parseTasks(lines("- [ ] windows\r", "- [x] line ends\r")).map((t) => [t.text, t.done]), [["windows", false], ["line ends", true]]);
});

test("due comes from 📅 or due::, whichever comes first; tags are those on the line", () => {
  const text = lines(
    "- [ ] Order timber 📅 2026-11-20 #shopping",
    "- [ ] Hire a mixer [due:: 2026-11-24] #garden/shed #garden",
    "- [ ] Both due:: 2026-12-01 then 📅 2026-12-05",
    "- [ ] No date, issue #123 and C# aren't tags, #2026plan is",
    "- [ ] 📅2026-11-30 without a space",
  );
  assert.deepEqual(parseTasks(text).map((t) => [t.due, t.tags]), [
    ["2026-11-20", ["#shopping"]],
    ["2026-11-24", ["#garden/shed", "#garden"]],
    ["2026-12-01", []],
    [null, ["#2026plan"]],
    ["2026-11-30", []],
  ]);
  // The markers stay in the text, since people read them.
  assert.equal(parseTasks(text)[0].text, "Order timber 📅 2026-11-20 #shopping");
});

test("tickLine changes only the status character of the task on that line", () => {
  const text = lines("# Shed", "- [ ] Order timber", "  - [ ] Hire a mixer", "- [x] Measure");
  assert.equal(tickLine(text, 2, "Hire a mixer", true), lines("# Shed", "- [ ] Order timber", "  - [x] Hire a mixer", "- [x] Measure"));
  assert.equal(tickLine(text, 3, "Measure", false), lines("# Shed", "- [ ] Order timber", "  - [ ] Hire a mixer", "- [ ] Measure"));
  // Already as asked: nothing to change.
  assert.equal(tickLine(text, 3, "Measure", true), text);
  // Any other status becomes done or open.
  assert.equal(tickLine("1) [/] Draw plans\r\n", 0, "Draw plans", true), "1) [x] Draw plans\r\n");
  assert.equal(tickLine("- [-] Cancelled", 0, "Cancelled", false), "- [ ] Cancelled");
});

test("tickLine finds a task that moved, and refuses when unsure", () => {
  const moved = lines("New line above", "# Shed", "- [ ] Order timber", "- [ ] Hire a mixer");
  assert.equal(tickLine(moved, 2, "Hire a mixer", true), lines("New line above", "# Shed", "- [ ] Order timber", "- [x] Hire a mixer"));
  // Two others read the same: which one is meant can't be known.
  const twice = lines("- [ ] Water plants", "- [ ] Feed cat", "- [ ] Water plants");
  assert.equal(tickLine(twice, 1, "Water plants", true), undefined);
  // On its own line, a duplicate elsewhere doesn't matter.
  assert.equal(tickLine(twice, 2, "Water plants", true), lines("- [ ] Water plants", "- [ ] Feed cat", "- [x] Water plants"));
  // The task was reworded, or its line is no longer a task: nothing is written.
  assert.equal(tickLine(lines("- [ ] Order oak timber"), 0, "Order timber", true), undefined);
  assert.equal(tickLine(lines("Order timber"), 0, "Order timber", true), undefined);
  assert.equal(tickLine(lines("```", "- [ ] Order timber", "```"), 1, "Order timber", true), undefined);
  assert.equal(tickLine("", 5, "Order timber", true), undefined);
});

/** A task's dates of the Tasks plugin, other than due, and its rule to repeat, when it has none. */
const NO_DATES = { completed: null, scheduled: null, start: null, created: null, repeats: null };

test("rows carry the note and line; a row is told apart by both", async () => {
  const f = fakeHost({
    "Projects/Shed.md": { fm: { status: "active" }, body: lines("# Shed", "- [ ] Order timber 📅 2026-11-20 #shopping", "- [x] Measure") },
    "Projects/Taxes.md": { tags: ["#admin"], body: "- [ ] File the return" },
    "Inbox/Idea.md": { body: "- [ ] Not in scope" },
  });
  const p = checkPanel({ view: "table", source: "tasks", from: "Projects" }, true).panel as Panel;
  const rows = await new DataLayer(f.host).panelData(p.source, p, FILES, { ttlMs: 0, now: NOW }) as Record<string, unknown>[];
  assert.deepEqual(rows, [
    { text: "Order timber 📅 2026-11-20 #shopping", done: false, status: " ", path: "Projects/Shed.md", name: "Shed", line: 1, due: "2026-11-20", ...NO_DATES, tags: ["#shopping"] },
    { text: "Measure", done: true, status: "x", path: "Projects/Shed.md", name: "Shed", line: 2, due: null, ...NO_DATES, tags: [] },
    { text: "File the return", done: false, status: " ", path: "Projects/Taxes.md", name: "Taxes", line: 0, due: null, ...NO_DATES, tags: [] },
  ]);
  assert.deepEqual(rows.map(rowKey), ["Projects/Shed.md:1", "Projects/Shed.md:2", "Projects/Taxes.md:0"]);
  const byTag = checkPanel({ view: "list", source: "tasks", from: "#admin", where: { done: false } }, true).panel as Panel;
  assert.deepEqual((await new DataLayer(f.host).panelData(byTag.source, byTag, FILES, { ttlMs: 0, now: NOW }) as { text: string }[]).map((r) => r.text), ["File the return"]);
});

test("each note is read once; a change re-reads only that note", async () => {
  const notes = Object.fromEntries(Array.from({ length: 2000 }, (_, i) => [`Projects/p${i}.md`, { body: `- [ ] task ${i}` }]));
  const f = fakeHost(notes);
  const read: string[] = [];
  const readFile = f.host.readFile;
  f.host.readFile = (path) => { read.push(path); return readFile(path); };
  const dl = new DataLayer(f.host);
  const p = checkPanel({ view: "number", source: "tasks", from: "Projects", where: { done: true } }, true).panel as Panel;
  const load = async () => (await dl.panelData(p.source, p, FILES, { ttlMs: 0, now: NOW }) as unknown[]).length;
  assert.equal(await load(), 0);
  assert.equal(read.length, 2000);
  await load();
  assert.equal(read.length, 2000);
  f.files.get("Projects/p7.md")!.body = "- [x] task 7";
  dl.fileChanged("Projects/p7.md");
  assert.equal(await load(), 1);
  assert.deepEqual(read.slice(2000), ["Projects/p7.md"]);
  // A deleted note's tasks go with it.
  f.files.delete("Projects/p7.md");
  dl.fileDeleted("Projects/p7.md");
  assert.equal(await load(), 0);
  assert.equal(read.length, 2001);
});

test("a change to a note's text alone reloads the panels reading its tasks", async () => {
  const fm = { app: "Tasks", panels: [{ view: "list", source: "tasks", from: "Projects", item: "{text}" }] };
  const t = fakeEnv({ "Apps/T.md": { fm }, "Projects/Shed.md": { fm: { status: "active" }, body: "- [ ] Order timber" } });
  const root = document.createElement("div");
  document.body.appendChild(root);
  new AppController(root, "Apps/T.md", t.env).load();
  await settle();
  assert.deepEqual([...root.querySelectorAll("li")].map((li) => li.textContent), ["Order timber"]);
  // The frontmatter stays the same; only the body gains a line.
  t.f.files.get("Projects/Shed.md")!.body = lines("- [ ] Order timber", "- [ ] Hire a mixer");
  t.changed("Projects/Shed.md");
  await settle();
  assert.deepEqual([...root.querySelectorAll("li")].map((li) => li.textContent), ["Order timber", "Hire a mixer"]);
});

test("tasks need from, read their scope, and tick lines with their own permission", () => {
  assert.deepEqual(checkPanel({ view: "list", source: "tasks" }, true).errors, ['source "tasks" needs "from" (a #tag or folder)']);
  const r = readSpec({
    app: "x",
    data: { work: { source: "tasks", from: "Projects" } },
    panels: [
      { view: "table", source: "work", where: { done: false }, columns: ["text", "done"], edit: ["done"] },
      { view: "number", source: "tasks", from: "#errand" },
    ],
  }, { path: "Apps/X.md" })!;
  assert.deepEqual(r.errors, []);
  assert.deepEqual(permissionsOf(r.spec!, "Apps/X.md"), ["read:#errand", "read:Projects", "tasks:Projects"]);
  assert.equal(describePermission("tasks:Projects"), "Tick tasks in notes in Projects");
  assert.equal(describePermission("read:Projects"), "Read notes in Projects");
});

test("only done can be edited on tasks, and a block can't be named tasks", () => {
  const p = { view: "table", source: "tasks", from: "Projects" } as Panel;
  assert.deepEqual(editErrors(p, ["done"]), []);
  assert.deepEqual(editErrors(p, ["done", "text"]), ['edit: only "done" can be changed on tasks']);
  assert.deepEqual(editErrors({ ...p, compute: { done: "true" } }, ["done"]), ['edit: "done" is computed']);
  assert.deepEqual(editPermissions(p, "edit"), [["tasks:Projects", "edit"]]);
  const r = readSpec({ app: "x", data: { tasks: { source: "chores" } }, panels: [{ view: "list", source: "chores" }] })!;
  assert.deepEqual(r.errors, ['data: "tasks" can\'t be a name; source: tasks already means tasks in notes']);
  assert.deepEqual(readSpec({ app: "x", panels: [{ view: "table", source: "tasks", from: "P", columns: ["text", "due"], edit: ["due"] }] })!.errors,
    ['panel 1: edit: only "done" can be changed on tasks']);
});

function openTasks(body: string) {
  const fm = { app: "Tasks", panels: [{ view: "table", source: "tasks", from: "Projects", columns: ["text", "done"], edit: ["done"] }] };
  const t = fakeEnv({ "Apps/T.md": { fm }, "Projects/Shed.md": { body } });
  const root = document.createElement("div");
  document.body.appendChild(root);
  new AppController(root, "Apps/T.md", t.env).load();
  return { ...t, root };
}

test("ticking a task writes its status character; the table updates in place", async () => {
  const { root, f, writes, notices } = openTasks(lines("# Shed", "- [ ] Order timber", "\t- [ ] Hire a mixer #garden", "- [x] Measure"));
  await settle();
  const tbody = root.querySelector("tbody")!;
  const boxes = [...tbody.querySelectorAll("input")] as HTMLInputElement[];
  assert.deepEqual(boxes.map((b) => [b.type, b.checked]), [["checkbox", false], ["checkbox", false], ["checkbox", true]]);
  boxes[1].checked = true;
  change(boxes[1]);
  await settle();
  assert.deepEqual(writes, ["Projects/Shed.md"]);
  assert.equal(f.files.get("Projects/Shed.md")!.body, lines("# Shed", "- [ ] Order timber", "\t- [x] Hire a mixer #garden", "- [x] Measure"));
  assert.equal(root.querySelector("tbody"), tbody, "patched in place, not redrawn");
  assert.equal(boxes[1].checked, true);
  boxes[2].checked = false;
  change(boxes[2]);
  await settle();
  assert.equal(f.files.get("Projects/Shed.md")!.body, lines("# Shed", "- [ ] Order timber", "\t- [x] Hire a mixer #garden", "- [ ] Measure"));
  assert.deepEqual(notices, []);
});

test("a task that moved is still ticked; one that changed isn't, and the panel shows the note as it is", async () => {
  const { root, f, writes, notices } = openTasks(lines("- [ ] Order timber", "- [ ] Hire a mixer"));
  await settle();
  // Someone adds a line above without the app hearing of it yet.
  f.files.get("Projects/Shed.md")!.body = lines("- [ ] Call the council", "- [ ] Order timber", "- [ ] Hire a mixer");
  const mixer = root.querySelectorAll("tbody input")[1] as HTMLInputElement;
  mixer.checked = true;
  change(mixer);
  await settle();
  assert.equal(f.files.get("Projects/Shed.md")!.body, lines("- [ ] Call the council", "- [ ] Order timber", "- [x] Hire a mixer"));
  assert.deepEqual(notices, []);
  assert.deepEqual([...root.querySelectorAll("tbody tr")].map((tr) => tr.textContent), ["Call the council", "Order timber", "Hire a mixer"]);

  // Now the timber task is reworded behind the app's back: nothing is written.
  f.files.get("Projects/Shed.md")!.body = lines("- [ ] Call the council", "- [ ] Order oak timber", "- [x] Hire a mixer");
  const before = writes.length;
  const shown = [...root.querySelectorAll("tbody input")] as HTMLInputElement[];
  shown[1].checked = true;
  change(shown[1]);
  await settle();
  assert.equal(writes.length, before);
  assert.deepEqual(notices, ["That task has changed; reload"]);
  assert.equal(f.files.get("Projects/Shed.md")!.body, lines("- [ ] Call the council", "- [ ] Order oak timber", "- [x] Hire a mixer"));
  // The fake vault didn't announce the edit, so the note's parse is still the old one; the panel
  // reloads what the data layer knows, and the box is put back.
  assert.equal((root.querySelectorAll("tbody input")[1] as HTMLInputElement).checked, false);
});

test("a task outside the panel's scope is never written", async () => {
  const { root, f, data, writes } = openTasks("- [ ] Order timber");
  await settle();
  const box = root.querySelector("tbody input") as HTMLInputElement;
  // The note moves out of the scope; the app hasn't heard of it yet (no flush).
  f.files.set("Inbox/Shed.md", f.files.get("Projects/Shed.md")!);
  f.files.delete("Projects/Shed.md");
  data.fileRenamed("Inbox/Shed.md", "Projects/Shed.md");
  box.checked = true;
  change(box);
  await settle();
  assert.deepEqual(writes, []);
  assert.equal(f.files.get("Inbox/Shed.md")!.body, "- [ ] Order timber");
});

test("a task reads each date of the Tasks plugin, from its emoji or its Dataview field", () => {
  const text = lines(
    "- [x] Paint the shed ➕ 2026-11-01 🛫 2026-11-10 ⏳ 2026-11-12 📅 2026-11-20 ✅ 2026-11-18",
    "- [x] Order timber [created:: 2026-11-02] [start:: 2026-11-11] [scheduled:: 2026-11-13] [due:: 2026-11-21] [completion:: 2026-11-19]",
    "- [ ] Hire a mixer ⏳2026-11-25 ➕️ 2026-11-03",
    "- [ ] No dates",
  );
  assert.deepEqual(parseTasks(text).map((t) => [t.created, t.start, t.scheduled, t.due, t.completed]), [
    ["2026-11-01", "2026-11-10", "2026-11-12", "2026-11-20", "2026-11-18"],
    ["2026-11-02", "2026-11-11", "2026-11-13", "2026-11-21", "2026-11-19"],
    ["2026-11-03", null, "2026-11-25", null, null],
    [null, null, null, null, null],
  ]);
});

test("ticking a line with a date of the Tasks plugin adds the done date as the Tasks plugin does, and unticking takes it away; any other line changes only its status", () => {
  // Late in the evening: the date is the local one.
  const now = new Date(2026, 10, 18, 23, 30);
  const tick = (line: string, done: boolean) => tickLine(line, 0, line.slice(6), done, now);
  assert.equal(tick("- [ ] Fix the gate 📅 2026-12-05", true), "- [x] Fix the gate 📅 2026-12-05 ✅ 2026-11-18");
  for (const date of ["⏳ 2026-11-20", "🛫 2026-11-20", "➕ 2026-11-01"]) assert.equal(tick(`- [ ] Call ${date}`, true), `- [x] Call ${date} ✅ 2026-11-18`);
  assert.equal(tick("- [x] Fix the gate 📅 2026-12-05 ✅ 2026-11-16", false), "- [ ] Fix the gate 📅 2026-12-05");
  // The done date goes before a block id; the line keeps its end.
  assert.equal(tickLine("- [ ] Fix the gate 📅 2026-12-05 ^gate\r\n- [ ] Oil the hinge", 0, "Fix the gate 📅 2026-12-05 ^gate", true, now), "- [x] Fix the gate 📅 2026-12-05 ✅ 2026-11-18 ^gate\r\n- [ ] Oil the hinge");
  assert.equal(tick("- [x] Fix the gate 📅 2026-12-05 ✅ 2026-11-18 ^gate", false), "- [ ] Fix the gate 📅 2026-12-05 ^gate");
  // No date of the Tasks plugin, or only Dataview fields, which Gizmo doesn't write: only the status.
  assert.equal(tick("- [ ] Buy milk #errand", true), "- [x] Buy milk #errand");
  assert.equal(tick("- [ ] Order timber [due:: 2026-11-21]", true), "- [x] Order timber [due:: 2026-11-21]");
  // Unticking takes Dataview's done date away too: the reader takes it for the done date.
  assert.equal(tick("- [x] Order timber [completion:: 2026-11-19]", false), "- [ ] Order timber");
  assert.equal(tick("- [x] Order timber [completion:: 2026-11-19] [due:: 2026-11-21]", false), "- [ ] Order timber [due:: 2026-11-21]");
  assert.equal(tick("- [x] Order timber (completion:: 2026-11-19) #shed", false), "- [ ] Order timber #shed");
  assert.equal(tick("- [x] Order timber completion:: 2026-11-19", false), "- [ ] Order timber");
});

test("Undo of a tick finds the task by its text before the done date; Undo of an untick puts back the date it took", () => {
  const now = new Date(2026, 10, 18, 12);
  const ticked = tickLine("- [ ] Pay rent 📅 2026-12-01", 0, "Pay rent 📅 2026-12-01", true, now)!;
  assert.equal(ticked, "- [x] Pay rent 📅 2026-12-01 ✅ 2026-11-18");
  assert.equal(tickLine(ticked, 0, "Pay rent 📅 2026-12-01", false, now), "- [ ] Pay rent 📅 2026-12-01");
  // Done on the 2nd, unticked by mistake on the 18th, then Undo: the 2nd again, also where it was the line's only date.
  for (const line of [
    "- [x] Pay rent 📅 2026-12-01 ✅ 2026-11-02", "- [x] Pay rent ✅ 2026-11-02",
    "- [x] Return the books [completion:: 2026-12-03] #errand", "- [x] Return the books completion:: 2026-12-03",
  ]) {
    const shown = line.slice(6);
    const unticked = tickLine(line, 0, shown, false, now) as string;
    assert.equal(tickLine(unticked, 0, shown, true, now), line);
  }
});

test("a task's repeats is the rule the Tasks plugin writes after 🔁, or null", () => {
  const text = lines(
    "- [ ] Water the plants 🔁 every week",
    "- [ ] Pay rent 🔁 every month 📅 2026-12-01",
    "- [ ] Service the bike 🔁️ every 2 months when done ⏳ 2026-12-10 #bike",
    "- [ ] Call mum 🔁 every weekday ^call",
    "- [ ] Buy milk",
  );
  assert.deepEqual(parseTasks(text).map((t) => t.repeats), ["every week", "every month", "every 2 months when done", "every weekday", null]);
  assert.equal(parseTasks(text)[1].text, "Pay rent 🔁 every month 📅 2026-12-01", "the marker stays in the text");
});

test("ticking a repeating task adds its next occurrence above it, as the Tasks plugin does: the same text, open, its dates moved by the rule", () => {
  const now = new Date(2026, 11, 6, 23, 30);
  const tick = (line: string) => tickLine(line, 0, line.slice(6), true, now);
  assert.equal(tick("- [ ] Water the plants 🔁 every day 📅 2026-12-06"), lines("- [ ] Water the plants 🔁 every day 📅 2026-12-07", "- [x] Water the plants 🔁 every day 📅 2026-12-06 ✅ 2026-12-06"));
  assert.equal(tick("- [ ] Bins out 🔁 every week ⏳ 2026-12-01"), lines("- [ ] Bins out 🔁 every week ⏳ 2026-12-08", "- [x] Bins out 🔁 every week ⏳ 2026-12-01 ✅ 2026-12-06"));
  assert.equal(tick("- [ ] Clean the filter 🔁 every 3 weeks 🛫 2026-11-30"), lines("- [ ] Clean the filter 🔁 every 3 weeks 🛫 2026-12-21", "- [x] Clean the filter 🔁 every 3 weeks 🛫 2026-11-30 ✅ 2026-12-06"));
  assert.equal(tick("- [ ] Take out the recycling 🔁 every 10 days 📅 2026-12-28"), lines("- [ ] Take out the recycling 🔁 every 10 days 📅 2027-01-07", "- [x] Take out the recycling 🔁 every 10 days 📅 2026-12-28 ✅ 2026-12-06"));
  // A month keeps its day, or takes the last day of a shorter month; so does a year.
  assert.equal(tick("- [ ] Pay rent 🔁 every month 📅 2027-01-31"), lines("- [ ] Pay rent 🔁 every month 📅 2027-02-28", "- [x] Pay rent 🔁 every month 📅 2027-01-31 ✅ 2026-12-06"));
  assert.equal(tick("- [ ] Pay rent 🔁 every 2 months 📅 2026-12-31"), lines("- [ ] Pay rent 🔁 every 2 months 📅 2027-02-28", "- [x] Pay rent 🔁 every 2 months 📅 2026-12-31 ✅ 2026-12-06"));
  assert.equal(tick("- [ ] Renew 🔁 every year 📅 2028-02-29"), lines("- [ ] Renew 🔁 every year 📅 2029-02-28", "- [x] Renew 🔁 every year 📅 2028-02-29 ✅ 2026-12-06"));
  assert.equal(tick("- [ ] Passport 🔁 every 10 years 📅 2026-12-15"), lines("- [ ] Passport 🔁 every 10 years 📅 2036-12-15", "- [x] Passport 🔁 every 10 years 📅 2026-12-15 ✅ 2026-12-06"));
  // Several dates: the first of due, scheduled and start moves by the rule, the others keep their days from it.
  assert.equal(tick("- [ ] Tax return 🔁 every year 🛫 2026-03-01 ⏳ 2026-04-01 📅 2026-04-15"),
    lines("- [ ] Tax return 🔁 every year 🛫 2027-03-01 ⏳ 2027-04-01 📅 2027-04-15", "- [x] Tax return 🔁 every year 🛫 2026-03-01 ⏳ 2026-04-01 📅 2026-04-15 ✅ 2026-12-06"));
  // No date: the next one has none either; the ticked one gets its done date, so the two are told apart.
  assert.equal(tick("- [ ] Stretch 🔁 every day"), lines("- [ ] Stretch 🔁 every day", "- [x] Stretch 🔁 every day ✅ 2026-12-06"));
  // The indent and bullet stay; the next one has no done, created or cancelled date, no id or block id, as the Tasks plugin writes it.
  assert.equal(tickLine(lines("# Home", "\t* [/] Descale the kettle 🔁 every 4 weeks ➕ 2026-11-01 🆔 kettle 📅 2026-12-04 ^kettle\r", "- [ ] Next"), 1, "Descale the kettle 🔁 every 4 weeks ➕ 2026-11-01 🆔 kettle 📅 2026-12-04 ^kettle", true, now),
    lines("# Home", "\t* [ ] Descale the kettle 🔁 every 4 weeks 📅 2027-01-01\r", "\t* [x] Descale the kettle 🔁 every 4 weeks ➕ 2026-11-01 🆔 kettle 📅 2026-12-04 ✅ 2026-12-06 ^kettle\r", "- [ ] Next"));
});

test("with when done, the next occurrence counts from the day it was done, and its other dates keep their days from the first of due, scheduled and start", () => {
  const now = new Date(2026, 11, 6, 9);
  const tick = (line: string) => tickLine(line, 0, line.slice(6), true, now);
  assert.equal(tick("- [ ] Mow the lawn 🔁 every 2 weeks when done 📅 2026-11-20"), lines("- [ ] Mow the lawn 🔁 every 2 weeks when done 📅 2026-12-20", "- [x] Mow the lawn 🔁 every 2 weeks when done 📅 2026-11-20 ✅ 2026-12-06"));
  assert.equal(tick("- [ ] Haircut 🔁 every month when done 🛫 2026-11-25 ⏳ 2026-11-28 📅 2026-12-01"),
    lines("- [ ] Haircut 🔁 every month when done 🛫 2026-12-31 ⏳ 2027-01-03 📅 2027-01-06", "- [x] Haircut 🔁 every month when done 🛫 2026-11-25 ⏳ 2026-11-28 📅 2026-12-01 ✅ 2026-12-06"));
  assert.equal(tick("- [ ] Dentist 🔁 every year when done ⏳ 2026-12-01"), lines("- [ ] Dentist 🔁 every year when done ⏳ 2027-12-06", "- [x] Dentist 🔁 every year when done ⏳ 2026-12-01 ✅ 2026-12-06"));
});

test("a task that repeats in a way Gizmo can't follow isn't ticked, and says why", () => {
  const now = new Date(2026, 11, 6, 9);
  for (const rule of ["every weekday", "every 2nd Tuesday", "every week on Monday", "every month on the 1st", "every 0 days", "every fortnight"]) {
    const line = `- [ ] Call mum 🔁 ${rule} 📅 2026-12-07`;
    assert.deepEqual(tickLine(line, 0, line.slice(6), true, now), { refused: CANT_REPEAT }, rule);
  }
  assert.equal(CANT_REPEAT, "This task repeats in a way Gizmo can't follow: tick it in its note, where the Tasks plugin makes the next one.");
  // Unticking such a line is as for any other.
  assert.equal(tickLine("- [x] Call mum 🔁 every weekday ✅ 2026-12-01", 0, "Call mum 🔁 every weekday ✅ 2026-12-01", false, now), "- [ ] Call mum 🔁 every weekday");
});

test("unticking a repeated task takes away its done date only; Undo of the tick puts back the one line it was; Undo of an untick puts back the date, with no new occurrence", () => {
  const now = new Date(2026, 11, 6, 9);
  const before = lines("# Home", "- [ ] Pay rent 🔁 every month 📅 2026-12-01", "- [ ] Stretch 🔁 every day");
  const rent = tickLine(before, 1, "Pay rent 🔁 every month 📅 2026-12-01", true, now) as string;
  assert.equal(rent, lines("# Home", "- [ ] Pay rent 🔁 every month 📅 2027-01-01", "- [x] Pay rent 🔁 every month 📅 2026-12-01 ✅ 2026-12-06", "- [ ] Stretch 🔁 every day"));
  // Unticked as a row shows it, with its done date: the next one stays, as with the Tasks plugin.
  assert.equal(tickLine(rent, 2, "Pay rent 🔁 every month 📅 2026-12-01 ✅ 2026-12-06", false, now),
    lines("# Home", "- [ ] Pay rent 🔁 every month 📅 2027-01-01", "- [ ] Pay rent 🔁 every month 📅 2026-12-01", "- [ ] Stretch 🔁 every day"));
  // Undo of the tick gives the text from before it, on the line it was on, even on another day.
  assert.equal(tickLine(rent, 1, "Pay rent 🔁 every month 📅 2026-12-01", false, new Date(2026, 11, 9)), before);
  // With no date, the next one reads as the task did: Undo still finds the ticked one below it.
  const stretch = tickLine(before, 2, "Stretch 🔁 every day", true, now) as string;
  assert.equal(stretch, lines("# Home", "- [ ] Pay rent 🔁 every month 📅 2026-12-01", "- [ ] Stretch 🔁 every day", "- [x] Stretch 🔁 every day ✅ 2026-12-06"));
  assert.equal(tickLine(stretch, 2, "Stretch 🔁 every day", false, now), before);
  // when done counts from the done date on the ticked line, whatever day the Undo is.
  const mow = tickLine("- [ ] Mow 🔁 every week when done 📅 2026-11-20", 0, "Mow 🔁 every week when done 📅 2026-11-20", true, now) as string;
  assert.equal(tickLine(mow, 0, "Mow 🔁 every week when done 📅 2026-11-20", false, new Date(2026, 11, 20)), "- [ ] Mow 🔁 every week when done 📅 2026-11-20");
  // The next one was changed meanwhile: it stays, and Undo takes back the tick alone.
  const edited = rent.replace("📅 2027-01-01", "📅 2027-01-03");
  assert.equal(tickLine(edited, 1, "Pay rent 🔁 every month 📅 2026-12-01", false, now),
    lines("# Home", "- [ ] Pay rent 🔁 every month 📅 2027-01-03", "- [ ] Pay rent 🔁 every month 📅 2026-12-01", "- [ ] Stretch 🔁 every day"));
  // Unticked, then Undo of the untick: the date comes back, and no second next one.
  const unticked = tickLine(rent, 2, "Pay rent 🔁 every month 📅 2026-12-01 ✅ 2026-12-06", false, now) as string;
  assert.equal(tickLine(unticked, 2, "Pay rent 🔁 every month 📅 2026-12-01 ✅ 2026-12-06", true, new Date(2026, 11, 9)), rent);
});

test("ticking a repeating task in an app adds its next one; Undo puts back the one line; one Gizmo can't follow says why, writes nothing and puts the box back", async () => {
  const body = lines("- [ ] Pay rent 🔁 every month 📅 2026-12-01", "- [ ] Call mum 🔁 every weekday");
  const t = openTasks(body);
  await settle();
  const boxes = [...t.root.querySelectorAll("tbody input")] as HTMLInputElement[];
  boxes[0].checked = true;
  change(boxes[0]);
  await settle();
  assert.equal(t.f.files.get("Projects/Shed.md")!.body, lines("- [ ] Pay rent 🔁 every month 📅 2027-01-01", "- [x] Pay rent 🔁 every month 📅 2026-12-01 ✅ 2026-11-18", "- [ ] Call mum 🔁 every weekday"));
  for (const entry of await t.activity.list("Apps/T.md")) await undoEntry(entry, t.undoIO);
  assert.equal(t.f.files.get("Projects/Shed.md")!.body, body);
  t.changed("Projects/Shed.md");
  await settle();
  const writes = t.writes.length;
  const call = [...t.root.querySelectorAll("tbody input")][1] as HTMLInputElement;
  call.checked = true;
  change(call);
  await settle();
  assert.deepEqual(t.notices, [CANT_REPEAT]);
  assert.equal(t.writes.length, writes);
  assert.equal(t.f.files.get("Projects/Shed.md")!.body, body);
  assert.equal(([...t.root.querySelectorAll("tbody input")][1] as HTMLInputElement).checked, false);
  assert.deepEqual([...t.root.querySelectorAll("tbody tr")].map((tr) => tr.textContent), ["Pay rent 🔁 every month 📅 2026-12-01", "Call mum 🔁 every weekday"]);
});

test("ticking a task in the Tasks plugin's format in an app stamps today's done date, which a panel counts as done this week; Undo takes the date back with the tick", async () => {
  const fm = {
    app: "Tasks",
    panels: [
      { view: "number", title: "Done this week", source: "tasks", from: "Projects", where: { completed: "this week" } },
      { view: "table", source: "tasks", from: "Projects", where: { done: false }, columns: ["text", "done"], edit: ["done"] },
    ],
  };
  const body = lines("- [ ] Fix the gate 📅 2026-12-05", "- [ ] Buy milk", "- [x] Sweep the path ✅ 2026-11-09");
  const t = fakeEnv({ "Apps/T.md": { fm }, "Projects/Shed.md": { body } });
  const root = document.createElement("div");
  document.body.appendChild(root);
  new AppController(root, "Apps/T.md", t.env).load();
  await settle();
  const done = () => root.querySelector(".gz-big")?.textContent;
  assert.equal(done(), "0", "done the week before");
  const boxes = [...root.querySelectorAll("tbody input")] as HTMLInputElement[];
  boxes[0].checked = true;
  change(boxes[0]);
  await settle();
  boxes[1].checked = true;
  change(boxes[1]);
  await settle();
  assert.equal(t.f.files.get("Projects/Shed.md")!.body, lines("- [x] Fix the gate 📅 2026-12-05 ✅ 2026-11-18", "- [x] Buy milk", "- [x] Sweep the path ✅ 2026-11-09"));
  assert.equal(done(), "1", "a plain line gets no date, so it isn't counted");
  for (const entry of await t.activity.list("Apps/T.md")) await undoEntry(entry, t.undoIO);
  assert.equal(t.f.files.get("Projects/Shed.md")!.body, body);
});
