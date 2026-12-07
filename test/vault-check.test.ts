import { document } from "./support/dom.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { whenText } from "../src/alert-status.ts";
import { PRIORITY, type Beat } from "../src/device.ts";
import { Ledger } from "../src/ledger-store.ts";
import { vaultReport, type VaultFacts } from "../src/vault-check.ts";
import { fakeBackground, savedAt } from "./support/fakes.ts";
// Loaded for its "obsidian" stand-in, which the check's window takes its classes from.
import { obsidian } from "./support/plugin.ts";

const { registerVaultCheck } = await import("../src/vault-check-view.ts");

// Check the vault: what Gizmo keeps that needs a look, each with where to go to fix it; nothing is
// fixed from the check itself.

const NOW = new Date(2026, 11, 6, 12, 0).getTime();
const DAY = 86_400_000;
const settle = async (n = 8) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 10)); };
const mac: Beat = { id: "mac", name: "Mac", host: "mac", priority: PRIORITY.desktop, seen: NOW - 60_000 };

function facts(over: Partial<VaultFacts> = {}): VaultFacts {
  return { now: NOW, me: "mac", beats: [mac], unreadable: [], logs: [], handEdited: [], copies: [], unread: [], toSend: [], ...over };
}

test("with nothing to look at, the check says who runs background work and that everything looks fine", () => {
  assert.deepEqual(vaultReport(facts()), [
    { text: `Background work runs on Mac (this device), last heard from ${whenText(mac.seen, new Date(NOW))}.` },
    { text: "Everything looks fine." },
  ]);
  const phone: Beat = { id: "phone", name: "iPhone", host: "", priority: PRIORITY.phone, seen: NOW - 2 * 3_600_000 };
  assert.deepEqual(vaultReport(facts({ beats: [{ ...mac, seen: NOW - 3_600_000 }, phone] })).map((i) => i.text), [
    `No device runs background work now: the last heard from was Mac, ${whenText(NOW - 3_600_000, new Date(NOW))}.`,
  ]);
});

test("each thing to look at is one item, with the note to open where its fix is", () => {
  const items = vaultReport(facts({
    unreadable: [{ dataPath: "Apps/Meds data.md", file: "Apps/Meds data/log/d1ipad00-2026-09.jsonl", bad: 2 }],
    logs: [
      { device: "d1ipad00", files: 3, notes: 2, newest: NOW - 40 * DAY },
      { device: "phone", files: 1, notes: 1, newest: NOW - 2 * DAY },
      { device: "mac", files: 4, notes: 2, newest: NOW - 50 * DAY },
    ],
    handEdited: [{ app: "Chores", path: "Apps/Chores.md" }],
    copies: [{ app: "Chores", path: "Apps/Chores.md", copies: ["Apps/Chores data 2.md"] }],
    unread: [{ kind: "Spend", path: "Kinds/Spend.md", files: ["Inbox/Bank/nov.csv", "Inbox/Bank/dec.csv"] }],
    failures: [{ kind: "Spend", path: "Kinds/Spend.md", file: "Inbox/Bank/bad.csv", error: "no Amount column" }],
    toSend: [{ kind: "Chore", path: "Kinds/Chore.md", rows: 3 }],
  }));
  assert.deepEqual(items.slice(1), [
    { text: "2 lines in Apps/Meds data/log/d1ipad00-2026-09.jsonl can't be read; Gizmo leaves them out.", open: "Apps/Meds data.md" },
    { text: `d1ipad00, last heard from ${new Date(NOW - 40 * DAY).toLocaleDateString("en-US", { month: "short", day: "numeric" })}, still has 3 log files in 2 data notes.` },
    { text: "Chores's data note was edited by hand: open Chores and select Import the edit or Discard.", open: "Apps/Chores.md" },
    { text: "A sync made a copy of Chores's data note: open Chores to see what it holds.", open: "Apps/Chores.md" },
    { text: "Spend isn't allowed, and 2 files wait in Inbox/Bank: open Spend and select Allow.", open: "Kinds/Spend.md" },
    { text: "Spend couldn't import Inbox/Bank/bad.csv: no Amount column.", open: "Kinds/Spend.md" },
    { text: "Chore has 3 rows waiting to be sent.", open: "Kinds/Chore.md" },
  ]);
});

test("a device not heard from in 30 days is named as its beat names it, and when it was last heard from is the later of its beat and its newest event", () => {
  const ipad: Beat = { id: "d1ipad00", name: "iPad", host: "", priority: PRIORITY.phone, seen: NOW - 35 * DAY };
  const items = vaultReport(facts({ beats: [mac, ipad], logs: [{ device: "d1ipad00", files: 1, notes: 1, newest: NOW - 60 * DAY }] }));
  assert.equal(items[1].text, `iPad, last heard from ${new Date(NOW - 35 * DAY).toLocaleDateString("en-US", { month: "short", day: "numeric" })}, still has 1 log file in 1 data note.`);
  assert.equal(vaultReport(facts({ beats: [mac, { ...ipad, seen: NOW - 3 * DAY }], logs: [{ device: "d1ipad00", files: 1, notes: 1, newest: NOW - 60 * DAY }] }))[1].text, "Everything looks fine.");
});

test("a log file's lines that aren't events are counted as it is read, and again as it grows", async () => {
  const path = "N data/log/a-2026-11.jsonl";
  const line = (n: number) => `{"t":"2026-11-19T08:00:0${n}.000Z/0","d":"a","op":"add","l":"s","row":"r${n}","v":{"n":${n}}}\n`;
  const files = new Map([[path, `${line(1)}not json\n`]]);
  const ledger = new Ledger({
    filesIn: (f) => [...files.keys()].filter((p) => p.startsWith(`${f}/`)), readFile: async (p) => files.get(p) ?? "",
    append: async () => {}, writeFile: async () => {}, frontmatter: () => undefined,
  }, () => "b", () => 0);
  assert.deepEqual(await ledger.logFiles("N data.md"), [{ path, bad: 1, newest: Date.parse("2026-11-19T08:00:01.000Z") }]);
  files.set(path, `${files.get(path)}{"op":"tick"}\n${line(2)}`);
  ledger.fileChanged(path);
  assert.deepEqual(await ledger.logFiles("N data.md"), [{ path, bad: 2, newest: Date.parse("2026-11-19T08:00:02.000Z") }]);
});

// ---- What the background gathers -----------------------------------------------------------------

const APP = "Apps/Chores.md";
const DATA = "Apps/Chores data.md";
const CHORES = { app: "Chores", panels: [{ view: "form", title: "Add", fields: { task: "text" }, save: "chores", shortcut: "add" }, { view: "table", source: "chores" }] };
const SPEND = { kind: "spend", fields: { amount: "number", memo: "text" }, import: { bank: { folder: "Inbox/Bank", amount: "-Amount", at: "Posted Date", memo: "Description" } } };
const CHORE = { kind: "chore", fields: { task: "text" }, share: { relay: "https://ntfy.sh", key: { secret: "chore-key" } } };

test("the background gathers what the check reports: unreadable log lines, old devices' logs, hand edits, copies, unread files and rows to send", async () => {
  const t = fakeBackground({ [APP]: { fm: CHORES }, "Kinds/Spend.md": { fm: SPEND }, "Kinds/Chore.md": { fm: CHORE } });
  t.denied.add("Kinds/Spend.md");
  await t.bg.start();
  await settle();
  for (const task of ["bins", "dishes"]) assert.equal((await t.bg.runFrom(APP, "add", { params: { task } })).ok, true);
  await t.env.store!("Kinds/Chore data.md", "Kinds/Chore.md").add("chore", { task: "mop" });
  await settle();
  // An iPad's log from September, with a line cut short.
  const ipadLog = "Apps/Chores data/log/d1ipad00-2026-09.jsonl";
  t.f.others.set(ipadLog, `{"t":"2026-09-01T08:00:00.000Z/0","d":"d1ipad00","op":"add","l":"chores","row":"r9","v":{"task":"old"}}\n{"t":"2026-09-01T08:01`);
  t.f.others.set(`${ipadLog.slice(0, -6)} 2.jsonl`, `{"op":"tick"}\nnot json\n`);
  t.data.fileChanged(ipadLog);
  // A hand edit, and a copy a sync made.
  const fm = t.f.files.get(DATA)!.fm!;
  t.f.files.set("Apps/Chores data 2.md", { fm: structuredClone(fm) });
  fm.chores = [{ task: "bins", at: savedAt("2026-11-18T12:00") }, { task: "laundry", at: savedAt("2026-11-18T12:00") }];
  t.changed(DATA);
  t.f.others.set("Inbox/Bank/nov.csv", ["Posted Date,Description,Amount", "11/17/2026,CORNER CAFE,-14.50", ""].join("\n"));
  await settle();

  const f = await t.bg.vaultFacts({ me: "d1mac000", beats: [{ ...mac, id: "d1mac000", seen: t.env.now().getTime() }] });
  assert.deepEqual(f.unreadable.map((u) => [u.file, u.bad]), [["Apps/Chores data/log/d1ipad00-2026-09 2.jsonl", 2]], "a line still being written isn't counted");
  assert.deepEqual(f.logs.find((l) => l.device === "d1ipad00"), { device: "d1ipad00", files: 2, notes: 1, newest: Date.parse("2026-09-01T08:00:00.000Z") });
  assert.deepEqual(f.handEdited, [{ app: "Chores", path: APP }]);
  assert.deepEqual(f.copies, [{ app: "Chores", path: APP, copies: ["Apps/Chores data 2.md"] }]);
  assert.deepEqual(f.unread, [{ kind: "Spend", path: "Kinds/Spend.md", files: ["Inbox/Bank/nov.csv"] }]);
  assert.deepEqual(f.toSend, [{ kind: "Chore", path: "Kinds/Chore.md", rows: 1 }]);
  assert.deepEqual(f.failures, [], "this device runs background work: what failed is known here");
  t.bg.stop();
});

test("what a kind's folder couldn't import is reported where background work runs, and only there", async () => {
  const t = fakeBackground({ "Kinds/Spend.md": { fm: SPEND } });
  t.f.others.set("Inbox/Bank/broken.json", "{\"Amount\": ");
  await t.bg.start();
  await settle();
  const f = await t.bg.vaultFacts({ me: "d1mac000", beats: [] });
  assert.equal(f.failures?.length, 1, JSON.stringify(f.failures));
  assert.deepEqual([f.failures![0].kind, f.failures![0].file], ["Spend", "Inbox/Bank/broken.json"]);
  t.device.background = false;
  assert.equal((await t.bg.vaultFacts({ me: "d1mac000", beats: [] })).failures, undefined);
  t.bg.stop();
});

test("a file that couldn't be imported is no longer reported once it is gone from its folder, or its way is renamed or taken out", async () => {
  const t = fakeBackground({ "Kinds/Spend.md": { fm: structuredClone(SPEND) } });
  t.f.others.set("Inbox/Bank/bad.json", "{\"Amount\": ");
  t.f.others.set("Inbox/Bank/broken.json", "{\"Amount\": ");
  await t.bg.start();
  await settle();
  const failed = async () => ((await t.bg.vaultFacts({ me: "d1mac000", beats: [] })).failures ?? []).map((x) => x.file);
  assert.deepEqual(await failed(), ["Inbox/Bank/bad.json", "Inbox/Bank/broken.json"]);
  t.f.others.delete("Inbox/Bank/broken.json");
  t.data.fileDeleted("Inbox/Bank/broken.json");
  await settle();
  assert.deepEqual(await failed(), ["Inbox/Bank/bad.json"]);
  // Read again under its new name, the file is told once, not under both names.
  t.f.files.get("Kinds/Spend.md")!.fm = { ...SPEND, import: { checking: SPEND.import.bank } };
  t.changed("Kinds/Spend.md");
  await t.bg.tick();
  await settle();
  assert.deepEqual(await failed(), ["Inbox/Bank/bad.json"]);
  t.f.files.get("Kinds/Spend.md")!.fm = { kind: "spend", fields: SPEND.fields };
  t.changed("Kinds/Spend.md");
  await t.bg.tick();
  await settle();
  assert.deepEqual(await failed(), []);
  t.bg.stop();
});

test("a file in an import folder none of whose lines can be read is told once and reported, not taken in silently", async () => {
  const t = fakeBackground({ "Kinds/Spend.md": { fm: structuredClone(SPEND) } });
  t.f.others.set("Inbox/Bank/dates.csv", "Posted Date,Amount,Description\nnot a date,4.50,Tea\nsoon,9,Cake\n");
  t.f.others.set("Inbox/Bank/good.csv", "Posted Date,Amount,Description\n2026-11-02,4.50,Tea\nsoon,9,Cake\n");
  await t.bg.start();
  await settle();
  const failures = (await t.bg.vaultFacts({ me: "d1mac000", beats: [] })).failures ?? [];
  assert.deepEqual(failures.map((x) => [x.file, x.error]), [["Inbox/Bank/dates.csv", "no row could be read (row 1: Posted Date isn't a date, …)"]]);
  assert.deepEqual(t.notices.filter((n) => n.includes("dates.csv")), ["Spend: couldn't import dates.csv: no row could be read (row 1: Posted Date isn't a date, …)"]);
  // One line read and one not: the row comes in, and the one skipped is told with it.
  assert.deepEqual(t.notices.filter((n) => n.includes("good.csv")), ["Imported 1 row from good.csv into Spend; 1 row skipped (row 2: Posted Date isn't a date)"]);
  await t.bg.tick();
  await settle();
  assert.equal(t.notices.filter((n) => n.includes("dates.csv")).length, 1, "told once");
  // Taken out of the folder, it's no longer reported.
  t.f.others.delete("Inbox/Bank/dates.csv");
  t.changed("Inbox/Bank/dates.csv");
  await settle();
  assert.deepEqual((await t.bg.vaultFacts({ me: "d1mac000", beats: [] })).failures ?? [], []);
  t.bg.stop();
});

test("Check the vault is a command; its window lists each item, and Open goes to the note where its fix is", async () => {
  const t = fakeBackground({ [APP]: { fm: CHORES } });
  await t.bg.start();
  await settle();
  assert.equal((await t.bg.runFrom(APP, "add", { params: { task: "bins" } })).ok, true);
  await settle();
  t.f.files.get(DATA)!.fm!.chores = [{ task: "laundry", at: savedAt("2026-11-18T12:00") }];
  t.changed(DATA);
  await settle();
  const opened: string[] = [];
  const commands: { id: string; name: string; callback(): void }[] = [];
  const me = { ...mac, id: "d1mac000", seen: t.env.now().getTime() };
  const plugin = {
    background: t.bg, device: { id: "d1mac000" }, beat: { beats: [me] },
    app: { workspace: { openLinkText: async (path: string) => { opened.push(path); } } },
    addCommand: (c: { id: string; name: string; callback(): void }) => { commands.push(c); },
  };
  registerVaultCheck(plugin as never);
  assert.deepEqual(commands.map((c) => [c.id, c.name]), [["check-vault", "Check the vault"]]);

  const proto = obsidian.Modal.prototype as unknown as { open?: () => void; close?: () => void };
  let shown: { title: Element; content: Element } | undefined;
  let closed = 0;
  proto.open = function (this: { titleEl: HTMLElement; contentEl: HTMLElement; onOpen(): void }) {
    this.titleEl = document.createElement("div");
    this.contentEl = document.createElement("div");
    this.onOpen();
    shown = { title: this.titleEl, content: this.contentEl };
  };
  proto.close = () => { closed++; };
  try {
    commands[0].callback();
    await settle();
    assert.equal(shown?.title.textContent, "Check the vault");
    const items = [...shown!.content.querySelectorAll("li")];
    assert.deepEqual(items.map((li) => li.querySelector("span")?.textContent), [
      `Background work runs on Mac (this device), last heard from ${whenText(me.seen, t.env.now())}.`,
      "Chores's data note was edited by hand: open Chores and select Import the edit or Discard.",
    ]);
    assert.ok(!items[0].querySelector("button"), "nothing to open for who runs background work");
    (items[1].querySelector("button") as HTMLElement).click();
    assert.deepEqual([opened, closed], [[APP], 1]);
  } finally {
    delete proto.open;
    delete proto.close;
  }
  t.bg.stop();
});
