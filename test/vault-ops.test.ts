import assert from "node:assert/strict";
import { test } from "node:test";
import { undoEntry, type UndoIO } from "../src/activity.ts";
import { CANT_REPEAT } from "../src/sources/tasks.ts";
import { vaultWrites, type VaultFiles } from "../src/vault-ops.ts";

/** Files in memory, as a folder on disk; `onRead` lets a test edit a file between a read and a write. */
function disk(initial: Record<string, string> = {}) {
  const files = new Map(Object.entries(initial));
  const log: string[] = [];
  let onRead: ((path: string, n: number) => void) | undefined;
  let reads = 0;
  const fs: VaultFiles = {
    normalize: (p) => p.replace(/\/+/g, "/"),
    exists: (p) => files.has(p),
    read: async (p) => {
      onRead?.(p, ++reads);
      if (!files.has(p)) throw new Error(`no ${p}`);
      return files.get(p)!;
    },
    write: async (p, text) => { log.push(`write ${p}`); files.set(p, text); },
    append: async (p, text) => { log.push(`append ${p}`); files.set(p, files.get(p)! + text); },
    create: async (p, text) => {
      if (files.has(p)) throw new Error(`${p} exists`);
      log.push(`create ${p}`);
      files.set(p, text);
    },
    processFrontmatter: async (p, fn) => {
      const fm = JSON.parse(files.get(p) || "{}") as Record<string, unknown>;
      fn(fm);
      log.push(`fm ${p}`);
      files.set(p, JSON.stringify(fm));
    },
    trash: async (p) => { log.push(`trash ${p}`); files.delete(p); },
  };
  return { files, log, fs, set onRead(f: typeof onRead) { onRead = f; } };
}

test("a line added while someone else edits the note keeps their edit: read again before writing, and made again", async () => {
  const d = disk({ "Daily.md": "# Today\n" });
  const w = vaultWrites(d.fs, JSON.stringify);
  // Between the read the line is added to and the check before writing, the person types.
  d.onRead = (_p, n) => { if (n === 1) d.files.set("Daily.md", "# Today\nTyped meanwhile\n"); };
  assert.equal(await w.appendLine("Daily.md", "- 09:00 walked"), false);
  assert.equal(d.files.get("Daily.md"), "# Today\nTyped meanwhile\n- 09:00 walked\n");
  assert.equal(await w.appendLine("New.md", "- first"), true, "made the note");
  assert.equal(d.files.get("New.md"), "- first\n");
});

test("a task is ticked from the text as it is when written; one that moved or changed isn't ticked at all", async () => {
  const d = disk({ "Tasks.md": "- [ ] Call\n- [ ] Pay\n" });
  const w = vaultWrites(d.fs, JSON.stringify);
  assert.equal(await w.setTaskDone("Tasks.md", 1, "Pay", true), true);
  assert.equal(d.files.get("Tasks.md"), "- [ ] Call\n- [x] Pay\n");
  assert.equal(await w.setTaskDone("Tasks.md", 0, "Email", true), false, "not there");
  assert.equal(await w.setTaskDone("Gone.md", 0, "Call", true), false);
  d.log.length = 0;
  assert.equal(await w.setTaskDone("Tasks.md", 1, "Pay", true), true, "already ticked");
  assert.deepEqual(d.log, [], "nothing to write, so nothing written");
});

test("a repeating task is ticked with its next occurrence above it; one that repeats in a way Gizmo can't follow is refused and nothing is written", async () => {
  const d = disk({ "Tasks.md": "- [ ] Bins out 🔁 every week 📅 2026-12-01\n- [ ] Call mum 🔁 every weekday\n" });
  const w = vaultWrites(d.fs, JSON.stringify);
  assert.equal(await w.setTaskDone("Tasks.md", 0, "Bins out 🔁 every week 📅 2026-12-01", true), true);
  const [next, ticked, rest] = d.files.get("Tasks.md")!.split("\n");
  assert.equal(next, "- [ ] Bins out 🔁 every week 📅 2026-12-08");
  assert.match(ticked, /^- \[x\] Bins out 🔁 every week 📅 2026-12-01 ✅ \d{4}-\d{2}-\d{2}$/);
  assert.equal(rest, "- [ ] Call mum 🔁 every weekday");
  d.log.length = 0;
  await assert.rejects(w.setTaskDone("Tasks.md", 2, "Call mum 🔁 every weekday", true), { message: CANT_REPEAT });
  assert.deepEqual(d.log, []);
  assert.equal(await w.setTaskDone("Tasks.md", 1, "Bins out 🔁 every week 📅 2026-12-01", false), true, "Undo of the tick");
  assert.equal(d.files.get("Tasks.md"), "- [ ] Bins out 🔁 every week 📅 2026-12-01\n- [ ] Call mum 🔁 every weekday\n");
});

test("Undo of an untick on a repeating task ticks it again without a next occurrence, also one whose rule Gizmo can't follow", async () => {
  const d = disk({ "Tasks.md": "- [x] Bins out 🔁 every week 📅 2026-12-01\n- [x] Call mum 🔁 every weekday\n" });
  const w = vaultWrites(d.fs, JSON.stringify);
  const io: UndoIO = { frontmatter: () => undefined, updateFrontmatter: w.updateFrontmatter, processText: w.processText, trashIf: w.trashIf, setTaskDone: w.setTaskDone };
  const undo = (line: number, text: string) =>
    undoEntry({ id: "e", at: 0, app: "Apps/A.md", actor: "you", what: "Tasks", undone: 0, changes: [{ kind: "task", path: "Tasks.md", line, text, done: false }] }, io);
  assert.equal(await w.setTaskDone("Tasks.md", 0, "Bins out 🔁 every week 📅 2026-12-01", false), true);
  assert.equal(await w.setTaskDone("Tasks.md", 1, "Call mum 🔁 every weekday", false), true);
  assert.equal(d.files.get("Tasks.md"), "- [ ] Bins out 🔁 every week 📅 2026-12-01\n- [ ] Call mum 🔁 every weekday\n");
  assert.deepEqual(await undo(0, "Bins out 🔁 every week 📅 2026-12-01"), { undone: 1, total: 1 });
  assert.deepEqual(await undo(1, "Call mum 🔁 every weekday"), { undone: 1, total: 1 });
  const [bins, mum, ...rest] = d.files.get("Tasks.md")!.split("\n");
  assert.match(bins, /^- \[x\] Bins out 🔁 every week 📅 2026-12-01 ✅ \d{4}-\d{2}-\d{2}$/);
  assert.match(mum, /^- \[x\] Call mum 🔁 every weekday ✅ \d{4}-\d{2}-\d{2}$/);
  assert.deepEqual(rest, [""], "no next occurrence added");
});

test("writes to one note run one after another; the policy note is never written; a note made is never overwritten", async () => {
  const d = disk({ "Apps/A data.md": "{}" });
  // YAML as a host writes it, ending in a line break.
  const w = vaultWrites(d.fs, (fm) => `${JSON.stringify(fm)}\n`);
  await Promise.all([1, 2, 3].map((n) => w.writeFrontmatter("Apps/A data.md", (fm) => { fm.list = [...(fm.list as number[] ?? []), n]; })));
  assert.deepEqual(JSON.parse(d.files.get("Apps/A data.md")!).list, [1, 2, 3]);
  await assert.rejects(w.writeFrontmatter("Gizmo POLICY.md", () => {}), /your Gizmo policy/);
  await assert.rejects(w.appendLine("gizmo policy.md", "x"), /your Gizmo policy/);
  // Whatever the host makes of a path, another spelling of the policy note's is still the policy note's.
  for (const path of ["./Gizmo policy.md", "Gizmo policy.md/", ".//gizmo policy.md", "Gizmo policy.md/."]) await assert.rejects(w.appendLine(path, "x"), /your Gizmo policy/, path);
  for (const path of ["Apps/../Gizmo policy.md", "../Outside.md", "/etc/x.md", ""]) await assert.rejects(w.appendLine(path, "x"), /isn't a path in this vault/, path);
  assert.deepEqual(d.log.filter((l) => /policy|Outside|etc/i.test(l)), []);
  // A note's own path under another spelling is that note.
  await w.appendLine("./Notes//Daily.md", "- x");
  assert.equal(d.files.get("Notes/Daily.md"), "- x\n");
  assert.equal(await w.createNote("Bets/B.md", { stake: 5 }, "Body\n"), "---\n{\"stake\":5}\n---\nBody\n");
  assert.equal(await w.createNote("Bets/B.md", { stake: 9 }, ""), false);
  assert.equal(await w.updateFrontmatter("Nope.md", () => {}), false);
  await w.writeFrontmatter("Made.md", (fm) => { fm.a = 1; });
  assert.equal(d.files.get("Made.md"), "{\"a\":1}");
});

test("a note is trashed only while it holds what the app wrote", async () => {
  const d = disk({ "Bets/B.md": "made" });
  const w = vaultWrites(d.fs, JSON.stringify);
  assert.equal(await w.trashIf("Bets/B.md", (t) => t === "edited"), "changed");
  assert.equal(await w.trashIf("Bets/B.md", (t) => t === "made"), "trashed");
  assert.equal(await w.trashIf("Bets/B.md", () => true), "gone");
});

test("a write to a note that vanished a moment before writes nothing and says so", async () => {
  const d = disk({ "N.md": "{}" });
  const fs: VaultFiles = { ...d.fs, processFrontmatter: async () => { throw new Error("ENOENT"); }, vanished: async () => true };
  assert.equal(await vaultWrites(fs, JSON.stringify).updateFrontmatter("N.md", () => {}), false);
  const still: VaultFiles = { ...fs, vanished: async () => false };
  await assert.rejects(vaultWrites(still, JSON.stringify).updateFrontmatter("N.md", () => {}), /ENOENT/);
});
