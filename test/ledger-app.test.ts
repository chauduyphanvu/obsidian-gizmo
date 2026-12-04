import { document } from "./support/dom.ts";
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { AppController } from "../src/app.ts";
import { Ledger, rowIdOf } from "../src/ledger-store.ts";
import { fakeEnv, listsIn, savedAt } from "./support/fakes.ts";

const APP = "Apps/Chores.md";
const DATA = "Apps/Chores data.md";
const settle = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 10)); };
const text = (el: Element | null | undefined) => el?.textContent ?? "";
const started: AppController[] = [];
afterEach(() => { for (const c of started.splice(0)) c.dispose(); });

const CHORES = {
  app: "Chores",
  panels: [
    { view: "form", title: "Add", fields: { task: "text" }, save: "chores" },
    { view: "table", title: "Chores", source: "chores", columns: ["task", "who"], edit: ["who"] },
  ],
};

function open() {
  const t = fakeEnv({ [APP]: { fm: CHORES } });
  const root = document.createElement("div");
  document.body.appendChild(root);
  const c = new AppController(root, APP, t.env);
  started.push(c);
  c.load();
  const add = async (task: string) => {
    (root.querySelector("form input") as HTMLInputElement).value = task;
    root.querySelector("form")!.dispatchEvent(new window.Event("submit"));
    await settle();
  };
  /** Another device on the same synced files. */
  const other = new Ledger({
    filesIn: (f) => t.f.host.filesIn!(f), readFile: (p) => t.f.host.readFile(p), append: (p, s) => t.f.host.append!(p, s),
    writeFile: (p, s) => t.f.host.writeFile!(p, s), frontmatter: (p) => t.f.host.frontmatter(p),
  }, () => "phone000", () => t.f.host.now());
  return { ...t, root, add, other };
}

test("a data note edited by hand shows a card; Import takes the edit in, as events, and the card goes", async () => {
  const t = open();
  await settle();
  await t.add("bins");
  await t.add("dishes");
  assert.equal(t.root.querySelector(".gz-hand-edit"), null);
  const fm = t.f.files.get(DATA)!.fm!;
  fm.chores = [{ task: "bins", at: savedAt("2026-11-18T12:00") }, { task: "laundry", at: savedAt("2026-11-18T12:00") }];
  t.changed(DATA);
  await settle();
  assert.equal(text(t.root.querySelector(".gz-hand-edit .gz-title")), "Chores data was edited by hand");
  assert.deepEqual([...t.root.querySelectorAll(".gz-hand-edit li")].map(text), ["chores: 1 row added or changed; 1 row taken out or changed"]);
  // Until then the app shows what it keeps.
  assert.deepEqual([...t.root.querySelectorAll("tbody tr td:first-child")].map(text), ["bins", "dishes"]);
  [...t.root.querySelectorAll(".gz-hand-edit button")].find((b) => b.textContent === "Import the edit")!.dispatchEvent(new window.Event("click"));
  await settle();
  assert.equal(t.root.querySelector(".gz-hand-edit"), null);
  assert.deepEqual([...t.root.querySelectorAll("tbody tr td:first-child")].map(text), ["bins", "laundry"]);
  assert.deepEqual((listsIn(t.f.files.get(DATA)!.fm)!.chores as { task: string }[]).map((r) => r.task), ["bins", "laundry"]);
});

test("Discard writes the note back as the app keeps it", async () => {
  const t = open();
  await settle();
  await t.add("bins");
  t.f.files.get(DATA)!.fm!.chores = [];
  t.changed(DATA);
  await settle();
  assert.ok(t.root.querySelector(".gz-hand-edit"));
  [...t.root.querySelectorAll(".gz-hand-edit button")].find((b) => b.textContent === "Discard it")!.dispatchEvent(new window.Event("click"));
  await settle();
  assert.equal(t.root.querySelector(".gz-hand-edit"), null);
  assert.deepEqual((listsIn(t.f.files.get(DATA)!.fm)!.chores as { task: string }[]).map((r) => r.task), ["bins"]);
});

test("a cell two devices set at once shows the other value as a chip; picking it keeps that one", async () => {
  const t = open();
  await settle();
  await t.add("bins");
  const [row] = (await t.data.ledger!.state(DATA)).lists.get("chores")!.rows;
  const id = rowIdOf(row)!;
  // Both set who from nothing, neither having seen the other's.
  await t.data.ledger!.write(DATA, [{ op: "set", l: "chores", row: id, f: "who", v: "Ann", from: undefined }]);
  await t.other.write(DATA, [{ op: "set", l: "chores", row: id, f: "who", v: "Bo", from: undefined }]);
  for (const p of t.f.others.keys()) t.changed(p);
  await settle();
  const cell = t.root.querySelectorAll("tbody tr td")[1];
  const shown = (cell.querySelector("input") as HTMLInputElement).value;
  const chip = cell.querySelector(".gz-conflict")!;
  assert.ok(["Ann", "Bo"].includes(shown));
  assert.equal(text(chip), `or ${shown === "Ann" ? "Bo" : "Ann"}`);
  chip.dispatchEvent(new window.Event("click"));
  await settle();
  const after = t.root.querySelectorAll("tbody tr td")[1];
  assert.equal((after.querySelector("input") as HTMLInputElement).value, shown === "Ann" ? "Bo" : "Ann");
  assert.equal(after.querySelector(".gz-conflict"), null, "picking one settles it");
});

// ---- Copies a sync made ---------------------------------------------------------------------------

test("a sync's copy of a data note is known only by a name made from that note's own, as each sync service names one", async () => {
  const { syncCopies } = await import("../src/ledger-store.ts");
  const aurora = "Apps/Aurora watch data.md";
  const copies = [
    "Apps/Aurora watch data (conflict iPhone 20261118-120000).md",
    "Apps/Aurora watch data 2.md",
    "Apps/Aurora watch data (Vu's conflicted copy 2026-11-18).md",
    "Apps/Aurora watch data.sync-conflict-20261118-120000-ABCD123.md",
  ];
  const nearMisses = [
    aurora,
    "Apps/Aurora watch data 1.md",
    "Apps/Aurora watch data 2 notes.md",
    "Apps/Aurora watch data copy.md",
    "Apps/Aurora watch data (conflict iPhone 2026-11-18).md",
    "Apps/Aurora watch data.sync-conflict-20261118.md",
    "Apps/Aurora watch (conflict iPhone 20261118-120000).md",
    "Apps/My Aurora watch data 2.md",
    "Notes/Aurora watch data 2.md",
    "Apps/Old/Aurora watch data 2.md",
  ];
  assert.deepEqual(syncCopies(aurora, [...nearMisses, ...copies]), [...copies].sort());
  // A name's own brackets and dots are only text.
  assert.deepEqual(syncCopies("v1.2 (old) data.md", ["v1.2 (old) data 2.md", "v1x2 (old) data 2.md", "v1.2 old data 2.md"]), ["v1.2 (old) data 2.md"]);
});

test("copies a sync made whose every row is in the logs: one card offers to move them to the trash, after asking; a note of that name with no snapshot stays", async () => {
  const t = open();
  const asked: string[][] = [];
  const trashed: string[] = [];
  t.env.askToTrash = async (heading, lines) => { asked.push([heading, ...lines]); return true; };
  t.env.trash = async (path) => { trashed.push(path); t.f.files.delete(path); };
  await settle();
  await t.add("bins");
  await t.add("dishes");
  const fm = t.f.files.get(DATA)!.fm!;
  // One copy from before dishes was added: a copy that lacks rows holds nothing the logs don't.
  const older = structuredClone(fm);
  (older.chores as unknown[]).pop();
  (older["gizmo-ids"] as Record<string, string[]>).chores.pop();
  t.f.files.set("Apps/Chores data (conflict iPhone 20261118-120000).md", { fm: structuredClone(fm) });
  t.f.files.set("Apps/Chores data 2.md", { fm: older });
  t.f.files.set("Apps/Chores data 3.md", { fm: { chores: [{ task: "mine" }] } });
  t.changed(DATA);
  await settle();
  assert.equal(text(t.root.querySelector(".gz-sync-copies")), "2 copies of Chores data that a sync made; every row in them is in the logs.Move them to trash");
  [...t.root.querySelectorAll(".gz-sync-copies button")].find((b) => b.textContent === "Move them to trash")!.dispatchEvent(new window.Event("click"));
  await settle();
  assert.deepEqual(asked, [["Move 2 copies of Chores data to the trash?", "Chores data (conflict iPhone 20261118-120000)", "Chores data 2"]]);
  assert.deepEqual(trashed, ["Apps/Chores data (conflict iPhone 20261118-120000).md", "Apps/Chores data 2.md"]);
  assert.ok(t.f.files.has("Apps/Chores data 3.md"));
  assert.equal(t.root.querySelector(".gz-sync-copies"), null);
});

test("a copy a sync made that holds rows the logs lack offers Import for it; Import takes them in with their ids, then it can go", async () => {
  const t = open();
  const asked: string[] = [];
  t.env.askToTrash = async (heading) => { asked.push(heading); return false; };
  t.env.trash = async () => assert.fail("asked, and the answer was Cancel");
  await settle();
  await t.add("bins");
  const copy = structuredClone(t.f.files.get(DATA)!.fm!);
  (copy.chores as unknown[]).push({ task: "laundry", at: savedAt("2026-11-18T12:00") });
  (copy["gizmo-ids"] as Record<string, string[]>).chores.push("aaaabbbbccccdddd");
  const path = "Apps/Chores data.sync-conflict-20261118-120000-ABCD123.md";
  t.f.files.set(path, { fm: copy });
  t.changed(DATA);
  await settle();
  assert.equal(text(t.root.querySelector(".gz-sync-copies")), "Chores data.sync-conflict-20261118-120000-ABCD123, a copy that a sync made, holds 1 row that the logs don't have.Import");
  [...t.root.querySelectorAll(".gz-sync-copies button")].find((b) => b.textContent === "Import")!.dispatchEvent(new window.Event("click"));
  await settle();
  const rows = (await t.data.ledger!.state(DATA)).lists.get("chores")!.rows;
  assert.deepEqual(rows.map((r) => r.task), ["bins", "laundry"]);
  assert.equal(rowIdOf(rows[1]), "aaaabbbbccccdddd", "the copy's id, so the add, should it come from its device, makes no second row");
  assert.equal(text(t.root.querySelector(".gz-sync-copies")), "1 copy of Chores data that a sync made; every row in it is in the logs.Move it to trash");
  [...t.root.querySelectorAll(".gz-sync-copies button")].find((b) => b.textContent === "Move it to trash")!.dispatchEvent(new window.Event("click"));
  await settle();
  assert.deepEqual(asked, ["Move this copy of Chores data to the trash?"]);
  assert.ok(t.f.files.has(path), "Cancel leaves it");
});

test("a copy a sync made with a row added by hand, its ids left as they were: only that row is new, even beside a row the logs changed since; Import takes it in once", async () => {
  const t = open();
  await settle();
  await t.add("bins");
  await t.add("dishes");
  const copy = structuredClone(t.f.files.get(DATA)!.fm!);
  (copy.chores as unknown[]).splice(1, 0, { task: "laundry", at: savedAt("2026-11-18T12:00") });
  const path = "Apps/Chores data (conflict iPad 20261204-111500).md";
  t.f.files.set(path, { fm: copy });
  const bins = rowIdOf((await t.data.ledger!.state(DATA)).lists.get("chores")!.rows[0])!;
  await t.data.ledger!.write(DATA, [{ op: "set", l: "chores", row: bins, f: "who", v: "Ann", from: undefined }]);
  t.changed(DATA);
  await settle();
  assert.equal(text(t.root.querySelector(".gz-sync-copies")), "Chores data (conflict iPad 20261204-111500), a copy that a sync made, holds 1 row that the logs don't have.Import");
  [...t.root.querySelectorAll(".gz-sync-copies button")].find((b) => b.textContent === "Import")!.dispatchEvent(new window.Event("click"));
  await settle();
  assert.deepEqual((await t.data.ledger!.state(DATA)).lists.get("chores")!.rows.map((r) => r.task), ["bins", "dishes", "laundry"]);
  assert.equal(text(t.root.querySelector(".gz-sync-copies")), "1 copy of Chores data that a sync made; every row in it is in the logs.");
});

test("another note named as a copy would be is no copy: a data note with logs of its own, or a `<name> 2` that holds none of this note's rows; a conflict's copy still is one", async () => {
  const t = open();
  await settle();
  await t.add("bins");
  // A duplicate of Chores data that another app's `store: Chores data 2` now names: it holds rows of Chores data, and logs of its own.
  const store = "Apps/Chores data 2.md";
  t.f.files.set(store, { fm: structuredClone(t.f.files.get(DATA)!.fm!) });
  await t.other.write(store, [{ op: "add", l: "chores", row: "1111222233334444", v: { task: "sweep" } }]);
  t.changed(DATA);
  await settle();
  assert.equal(text(t.root.querySelector(".gz-sync-copies")), "", "a data note of its own");
  // A note of that name too, with a snapshot's mark, but none of the rows of Chores data.
  const mark = t.f.files.get(DATA)!.fm!["gizmo-snapshot"];
  const stranger = { chores: [{ task: "mine" }], "gizmo-ids": { chores: ["aaaabbbbccccdddd"] }, "gizmo-snapshot": mark };
  t.f.files.set("Apps/Chores data 3.md", { fm: structuredClone(stranger) });
  t.changed(DATA);
  await settle();
  assert.equal(text(t.root.querySelector(".gz-sync-copies")), "", "nothing shows it is a copy of Chores data");
  t.f.files.set("Apps/Chores data (conflict iPhone 20261118-120000).md", { fm: structuredClone(stranger) });
  t.changed(DATA);
  await settle();
  assert.equal(text(t.root.querySelector(".gz-sync-copies")), "Chores data (conflict iPhone 20261118-120000), a copy that a sync made, holds 1 row that the logs don't have.Import");
});
