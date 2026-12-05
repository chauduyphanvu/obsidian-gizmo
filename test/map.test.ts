import assert from "node:assert/strict";
import { test } from "node:test";
import type { Entry } from "../src/activity.ts";
import { askGroup, buildMap, everyWords, writersOf } from "../src/map.ts";
import { fakeBackground } from "./support/fakes.ts";

const NOTES = {
  "Apps/Meds.md": {
    fm: {
      app: "Log every dose",
      panels: [
        { view: "button", label: "Took meds", save: "doses", shortcut: "took-meds", then: { app: "[[Inbox]]", do: "add", fill: { task: "Refill" } } },
        { view: "number", title: "Doses today", source: "doses", agg: "count", alert: ">= 3" },
      ],
    },
  },
  "Apps/Inbox.md": {
    fm: {
      app: "Capture tasks",
      panels: [{ view: "form", title: "Add", fields: { task: "text" }, append: "Tasks/Inbox", line: "- [ ] {task}", shortcut: "add" }],
    },
  },
  "Apps/Weather.md": {
    fm: {
      app: "Weather",
      data: { now: { source: "https://api.example.com/now", record: "1h", into: "temps" } },
      panels: [{ view: "number", source: "now", field: "t", alert: "> 30", then: { app: "[[Inbox]]", do: "add", fill: { task: "Water the plants" } } }],
    },
  },
  "Apps/Projects.md": {
    fm: { app: "Projects", panels: [{ view: "board", source: "notes", from: "Projects", group: "status" }] },
  },
  "Apps/Journal.md": { fm: { app: "Journal", panels: [{ view: "form", fields: { line: "text" }, append: "Apps/Journal", line: "- {line}" }] } },
  "Projects/Garden.md": { fm: { status: "idea" } },
  "Tasks/Inbox.md": { fm: {} },
};

async function summaries() {
  const t = fakeBackground(NOTES, { "https://api.example.com/now": { t: 21 } });
  await t.bg.start();
  return { t, apps: t.bg.list() };
}

test("the background lists each app with its asks, shortcuts, records, alerts and thens, the target found", async () => {
  const { apps } = await summaries();
  const meds = apps.find((a) => a.path === "Apps/Meds.md")!;
  assert.deepEqual(meds.shortcuts, [{ id: "took-meds", label: "Took meds", view: "button", fields: [] }]);
  assert.deepEqual(meds.thens, [{ from: "Took meds", app: "[[Inbox]]", do: "add", path: "Apps/Inbox.md" }]);
  assert.deepEqual(meds.alerts, [{ title: "Doses today", then: undefined }]);
  assert.equal(meds.dataPath, "Apps/Meds data.md");
  assert.deepEqual(meds.wanted, ["run:Inbox#add"]);
  const weather = apps.find((a) => a.path === "Apps/Weather.md")!;
  assert.deepEqual(weather.records, [{ block: "now", list: "temps", everyMs: 3_600_000 }]);
  assert.deepEqual(weather.alerts[0].then, { app: "[[Inbox]]", do: "add", path: "Apps/Inbox.md" });
  assert.deepEqual(weather.thens, [], "an alert's then is listed with its alert");
  assert.equal(apps.find((a) => a.path === "Apps/Journal.md")!.writesSelf, true);
  assert.equal(meds.writesSelf, false);
});

test("the map: state from the grants, asks grouped and marked new, what makes each app act, who runs it", async () => {
  const { apps } = await summaries();
  const grants = {
    "Apps/Meds.md": ["run:Inbox#add"],
    "Apps/Inbox.md": [],
    "Apps/Weather.md": ["net:api.example.com"],
    "Daily.md#abc": ["net:api.example.com"],
    "Components/Review.md": ["edit:Decisions"],
  };
  const map = buildMap(apps, grants, [["Components/Review.md", "Decisions"]], []);
  const by = (name: string) => map.apps.find((a) => a.name === name)!;
  assert.equal(by("Meds").state, "allowed");
  assert.equal(by("Inbox").state, "paused", "it now writes Tasks/Inbox.md, which wasn't allowed");
  assert.deepEqual(by("Inbox").asks.map((a) => [a.group, a.text, a.isNew]), [["Changes", "Add lines to Tasks/Inbox.md", true]]);
  assert.equal(by("Projects").state, "not-opened");
  assert.deepEqual(by("Projects").asks.map((a) => a.isNew), [false, false], "nothing is new before anything was allowed");
  assert.deepEqual(by("Weather").acts, [
    "Records now into temps every hour",
    "When “Weather” turns true, runs “add” in Inbox",
  ]);
  assert.deepEqual(by("Meds").acts, ["Tells you when “Doses today” turns true", "“Took meds” then runs “add” in Inbox"]);
  assert.deepEqual(by("Inbox").runBy.map((r) => [r.name, r.do]), [["Meds", "add"], ["Weather", "add"]]);
  assert.deepEqual(map.apps.map((a) => a.name), ["Inbox", "Journal", "Meds", "Projects", "Weather"]);
  assert.deepEqual(map.embeds, [{ key: "Daily.md#abc", hostPath: "Daily.md", allowed: ["net:api.example.com"] }]);
  assert.deepEqual(map.lenses, [{ path: "Components/Review.md", name: "Review", scope: "Decisions", allowed: ["edit:Decisions"] }]);
});

test("the map shows each app's last change from the activity log", async () => {
  const { apps } = await summaries();
  const activity: Entry[] = [
    { id: "2", at: 2000, app: "Apps/Meds.md", actor: "link", what: "Took meds", undone: 0, changes: [{ kind: "row-added", path: "Apps/Meds data.md", list: "doses", row: { at: "2026-11-18T09:00" } }] },
    { id: "1", at: 1000, app: "Apps/Meds.md", actor: "you", what: "Took meds", undone: 0, changes: [] },
  ];
  const meds = buildMap(apps, {}, [], activity).apps.find((a) => a.name === "Meds")!;
  assert.deepEqual(meds.last, { at: 2000, actor: "A link", what: "Saved a row to doses in Meds data" });
  // A change since undone is still the last thing that happened, and says it was undone.
  const undone = [{ ...activity[0], undone: 1 }, activity[1]];
  assert.equal(buildMap(apps, {}, [], undone).apps.find((a) => a.name === "Meds")!.last!.what, "Saved a row to doses in Meds data (undone)");
  const inScope = () => false;
  assert.equal(writersOf("Apps/Meds data.md", apps, undone, inScope)[0].last!.what, "Saved a row to doses in Meds data (undone)");
});

test("which apps can change a note: data notes, appended notes, scopes, the app's own note, and the log", async () => {
  const { t, apps } = await summaries();
  const inScope = (scope: string, path: string) => t.data.inScope(scope, path);
  const names = (path: string, activity: Entry[] = []) => writersOf(path, apps, activity, inScope).map((w) => `${w.name}: ${w.reason ?? w.last?.what}`);
  assert.deepEqual(names("Apps/Meds data.md"), ["Meds: keeps its data here"]);
  assert.deepEqual(names("Tasks/Inbox.md"), ["Inbox: Add lines to Tasks/Inbox.md"]);
  assert.deepEqual(names("Projects/Garden.md"), ["Projects: Change properties of notes in Projects"]);
  assert.deepEqual(names("Apps/Journal.md"), ["Journal: changes its own note"]);
  assert.deepEqual(names("Daily.md"), []);
  const activity: Entry[] = [
    { id: "1", at: 1000, app: "Apps/Old.md", actor: "you", what: "Log", undone: 0, changes: [{ kind: "line-added", path: "Daily.md", line: "walked", created: false }] },
  ];
  assert.deepEqual(names("Daily.md", activity), ["Old: Added to Daily the line “walked”"]);
});

test("words: permission groups and record intervals", () => {
  assert.equal(askGroup("read:Projects"), "Reads");
  assert.equal(askGroup("net:api.example.com"), "Fetches");
  assert.equal(askGroup("secret:key"), "Fetches");
  assert.equal(askGroup("send:api.example.com|typed.q"), "Sends");
  assert.equal(askGroup("post:api.example.com"), "Sends");
  assert.equal(askGroup("run:Inbox#add"), "Runs");
  assert.equal(askGroup("create:Books"), "Changes");
  assert.equal(everyWords(60_000), "every minute");
  assert.equal(everyWords(600_000), "every 10 minutes");
  assert.equal(everyWords(3_600_000), "every hour");
  assert.equal(everyWords(7_200_000), "every 2 hours");
  assert.equal(everyWords(86_400_000), "every day");
});

test("the background tells listeners when an app's keys change, and revoking drops its pins at once", async () => {
  const t = fakeBackground({
    "Apps/P.md": { fm: { app: "P", panels: [{ view: "number", title: "N", source: "items", agg: "count", pin: "status" }] } },
    "Apps/P data.md": { fm: { items: [{ a: 1 }] } },
  });
  await t.bg.start();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(t.out.status.length, 1);
  let told = 0;
  const stop = t.bg.onIndexChange(() => told++);
  t.f.files.get("Apps/P.md")!.fm = { app: "P", panels: [{ view: "number", title: "Count", source: "items", agg: "count", pin: "status" }] };
  t.changed("Apps/P.md");
  assert.equal(told, 1);
  stop();
  t.bg.revoked("Apps/P.md");
  assert.deepEqual(t.out.status, []);
});

test("gizmo blocks in a note's text, found by the key their grant is kept under", async () => {
  const { gizmoBlocks } = await import("../src/map.ts");
  const { blockKey } = await import("../src/hosted.ts");
  const text = "# Day\n```gizmo\nview: countdown\nto: 2027-01-01\n```\n\n````gizmo\napp: \"[[Meds]]\"\n````\n```js\nnot: this\n```\n";
  const blocks = gizmoBlocks(text);
  assert.deepEqual(blocks, ["view: countdown\nto: 2027-01-01", "app: \"[[Meds]]\""]);
  assert.equal(blockKey("Daily.md", blocks[0]), blockKey("Daily.md", "view: countdown\nto: 2027-01-01\n"));
});

test("the map as a canvas: reads on the left, apps in the middle, writes on the right, a line per then", async () => {
  const { mapCanvas } = await import("../src/map-canvas.ts");
  const { apps } = await summaries();
  const exists = (path: string) => path !== "Apps/Meds data.md";
  const canvas = mapCanvas(apps, exists);
  const byText = (n: { file?: string; text?: string }) => n.file ?? n.text;
  const node = (name: string) => canvas.nodes.find((n) => byText(n) === name)!;
  const meds = node("Apps/Meds.md");
  const inbox = node("Apps/Inbox.md");
  assert.equal(meds.type, "file");
  assert.ok(node("api.example.com").x < meds.x && meds.x < node("Tasks/Inbox.md").x);
  assert.equal(node("Apps/Meds data.md").type, "text", "a data note not made yet is a text card");
  const label = (from: { id: string }, to: { id: string }) => canvas.edges.filter((e) => e.fromNode === from.id && e.toNode === to.id).map((e) => e.label);
  assert.deepEqual(label(meds, inbox), ["then: add"]);
  assert.deepEqual(label(node("api.example.com"), node("Apps/Weather.md")), ["fetches"]);
  assert.deepEqual(label(inbox, node("Tasks/Inbox.md")), ["adds lines"]);
  const projects = canvas.nodes.filter((n) => byText(n) === "Notes in Projects").sort((a, b) => a.x - b.x);
  assert.deepEqual(label(projects[0], node("Apps/Projects.md")), ["reads"], "what it reads is on the left");
  assert.deepEqual(label(node("Apps/Projects.md"), projects[1]), ["changes"], "and what it changes on the right");
  assert.equal(new Set(canvas.nodes.map((n) => n.id)).size, canvas.nodes.length, "ids are unique");
  assert.deepEqual(mapCanvas(apps, exists), canvas, "the same apps make the same canvas");
});

test("a note that can be both made and changed by an app is said to be changed by it, since it is there", async () => {
  const t = fakeBackground({
    "Apps/Visits.md": { fm: { app: "Visits", panels: [
      { view: "form", fields: { title: "text" }, save: "Health/" },
      { view: "table", source: "notes", from: "Health", edit: ["done"], columns: ["name", "done"] },
    ] } },
    "Health/Dentist.md": { fm: { done: false } },
  });
  await t.bg.start();
  const app = t.bg.list().find((a) => a.path === "Apps/Visits.md")!;
  assert.deepEqual(app.wanted, ["create:Health", "edit:Health", "read:Health"]);
  const reasons = writersOf("Health/Dentist.md", t.bg.list(), [], (scope, path) => t.data.inScope(scope, path)).map((w) => w.reason);
  assert.deepEqual(reasons, ["Change properties of notes in Health"]);
});

test("which apps can change a kind's note: the ones that add and change its rows, which live in its data note", async () => {
  const t = fakeBackground({
    "Kinds/Spend.md": { fm: { kind: "spend", fields: { amount: "number", note: "text" } } },
    "Apps/Budget.md": { fm: { app: "Budget", panels: [{ view: "form", fields: ["amount", "note"], save: "[[Spend]]" }, { view: "number", source: "[[Spend]]", field: "amount", agg: "sum" }] } },
  });
  await t.bg.start();
  const inScope = (scope: string, path: string) => t.data.inScope(scope, path);
  const activity: Entry[] = [
    { id: "1", at: 1000, app: "Kinds/Spend.md", actor: "link", what: "Add", undone: 0, changes: [{ kind: "row-added", path: "Kinds/Spend data.md", list: "spend", row: { amount: 3 } }] },
  ];
  const names = writersOf("Kinds/Spend.md", t.bg.list(), activity, inScope, "Kinds/Spend data.md").map((w) => `${w.name}: ${w.reason ?? ""}${w.last ? ` · ${w.last.what}` : ""}`);
  assert.deepEqual(names, ["Budget: Add and change rows of Spend", "Spend: keeps its data here · Saved amount 3 to spend in Spend data"]);
  assert.deepEqual(writersOf("Kinds/Spend.md", t.bg.list(), activity, inScope).map((w) => w.name), [], "its own note, alone, no app changes");
});

// ---- Data with no app ---------------------------------------------------------------------------

const MARKED = { "gizmo-snapshot": { files: { "d1mac000-2026-11.jsonl": 1 }, at: "2026-11-18T11:00:00.000Z/0" }, habits: [{ name: "Run" }] };
const logOf = (dataPath: string) => `${dataPath.replace(/\.md$/, "")}/log/d1mac000-2026-11.jsonl`;
const LINE = `${JSON.stringify({ t: "2026-11-18T11:00:00.000Z/0", d: "d1mac000", op: "add", l: "habits", row: "r1", v: { name: "Run" } })}\n`;
const HABITS = { app: "Habits", panels: [{ view: "form", fields: { name: "text" }, save: "habits" }] };

/** What the map lists under Data with no app, from the fake vault as it is now. */
async function leftIn(t: ReturnType<typeof fakeBackground>): Promise<string[]> {
  const { dataLeftBehind, withoutSyncCopies } = await import("../src/map.ts");
  const { readMark } = await import("../src/ledger-store.ts");
  const { logFileParts } = await import("../src/ledger.ts");
  const marked = [...t.f.files].filter(([, n]) => readMark(n.fm) !== undefined).map(([path]) => path);
  const logged = [...t.f.others.keys()].filter((p) => logFileParts(p) && /\/log\/[^/]+$/.test(p)).map((p) => `${p.slice(0, p.lastIndexOf("/log/"))}.md`);
  const kept = t.bg.dataNotes().paths;
  const left = await withoutSyncCopies(dataLeftBehind(marked, logged, kept, (p) => t.f.files.has(p)), kept, (dataPath, paths) => t.data.ledger!.copiesOf(dataPath, paths));
  return left.map((d) => `${d.dataPath}${d.note ? " note" : ""}${d.log ? " log" : ""}`);
}

test("data with no app: a marked data note or a log nothing points at is listed; an app's, a kind's, a store's and a note's own are not", async () => {
  const t = fakeBackground({
    "Apps/Habits.md": { fm: HABITS },
    "Apps/Habits data.md": { fm: MARKED },
    "Apps/Weight.md": { fm: { ...HABITS, app: "Weight", store: "Logs/Weight" } },
    "Logs/Weight.md": { fm: MARKED },
    "Kinds/Chore.md": { fm: { kind: "chore", fields: { task: "text" } } },
    "Kinds/Chore data.md": { fm: MARKED },
    // A gizmo block or a lens in Trip may keep it.
    "Notes/Trip.md": { fm: {} },
    "Notes/Trip data.md": { fm: MARKED },
    "Old/Gone data.md": { fm: MARKED },
    // No snapshot wrote it, so it may be the person's own.
    "Old/Plain data.md": { fm: { habits: [{ name: "Walk" }] } },
  });
  for (const data of ["Apps/Habits data.md", "Logs/Weight.md", "Kinds/Chore data.md", "Old/Gone data.md", "Old/Lost data.md"]) t.f.others.set(logOf(data), LINE);
  await t.bg.start();
  assert.deepEqual(await leftIn(t), ["Old/Gone data.md note log", "Old/Lost data.md log"]);
});

test("data with no app: a deleted app's data is listed once a sync's rename can no longer bring the app back, and not while it can", async () => {
  const { RENAME_MS } = await import("../src/identity.ts");
  const t = fakeBackground({ "Apps/Habits.md": { fm: HABITS }, "Apps/Habits data.md": { fm: MARKED }, "Apps/Meds.md": { fm: { ...HABITS, app: "Meds" } } });
  t.f.others.set(logOf("Apps/Habits data.md"), LINE);
  await t.bg.start();
  const settle = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 10)); };
  const gone = async (path: string) => {
    t.f.files.delete(path);
    t.data.fileDeleted(path);
    t.f.flush();
    t.bg.noteChanged(path);
    await settle();
  };
  await gone("Apps/Habits.md");
  assert.deepEqual(await leftIn(t), [], "a sync's create may still come");
  assert.equal(t.bg.wentAlone("Apps/Habits.md"), true);
  assert.equal(t.bg.dataNotes().until, new Date(2026, 10, 18, 12, 0).getTime() + RENAME_MS);
  t.advance(RENAME_MS - 1000);
  assert.deepEqual(await leftIn(t), []);
  t.advance(2000);
  assert.deepEqual(await leftIn(t), ["Apps/Habits data.md note log"]);
  assert.equal(t.bg.dataNotes().until, undefined);
  // Meds renamed on another device: its delete, then its create, as a sync brings them; its data comes along under the new name.
  t.f.files.set("Apps/Meds data.md", { fm: MARKED });
  await gone("Apps/Meds.md");
  t.f.files.set("Health/Pills.md", { fm: { ...HABITS, app: "Meds" } });
  t.changed("Health/Pills.md");
  t.bg.noteChanged("Health/Pills.md");
  await settle();
  assert.deepEqual(t.out.renamed, [["Apps/Meds.md", "Health/Pills.md"]]);
  assert.equal(t.bg.wentAlone("Apps/Meds.md"), false, "a rename: nothing is told");
  t.f.files.delete("Apps/Meds data.md");
  t.f.files.set("Health/Pills data.md", { fm: MARKED });
  t.advance(RENAME_MS + 1000);
  assert.deepEqual(await leftIn(t), ["Apps/Habits data.md note log"]);
});

test("data with no app: an app deleted moments after it was made went alone too; it is no rename of itself", async () => {
  const { RENAME_MS } = await import("../src/identity.ts");
  const t = fakeBackground({});
  t.f.others.set(logOf("Apps/Jar data.md"), LINE);
  await t.bg.start();
  const settle = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 10)); };
  t.f.files.set("Apps/Jar.md", { fm: { ...HABITS, app: "Jar" } });
  t.changed("Apps/Jar.md");
  t.bg.noteChanged("Apps/Jar.md");
  await settle();
  t.advance(30_000);
  t.f.files.delete("Apps/Jar.md");
  t.data.fileDeleted("Apps/Jar.md");
  t.f.flush();
  t.bg.noteChanged("Apps/Jar.md");
  await settle();
  assert.deepEqual(t.out.renamed, []);
  assert.equal(t.bg.wentAlone("Apps/Jar.md"), true);
  t.advance(RENAME_MS + 1000);
  assert.deepEqual(await leftIn(t), ["Apps/Jar data.md log"]);
});

test("data with no app: the delete notice sends the person to the map only for what the map lists, and says it lists it after the wait for a rename", async () => {
  const { obsidian } = await import("./support/plugin.ts");
  const { default: GizmoPlugin } = await import("../src/main.ts");
  const notes: Record<string, Record<string, unknown>> = { "Apps/Weight data.md": { weights: [{ kg: 80 }] }, "Apps/Jar data.md": MARKED };
  const fileOf = (path: string) => (notes[path] ? Object.assign(new obsidian.TFile(), { path }) : null);
  const app = {
    vault: { getFileByPath: fileOf, getAbstractFileByPath: fileOf, getFolderByPath: () => null },
    metadataCache: { getFileCache: (f: { path: string }) => ({ frontmatter: notes[f.path] }) },
  };
  const plugin = new GizmoPlugin(app as never, { id: "gizmo", dir: ".obsidian/plugins/gizmo" } as never);
  Object.assign(plugin, { background: { wentAlone: () => true } });
  const told = (appPath: string, dataPath: string) => {
    obsidian.Notice.shown.length = 0;
    (plugin as unknown as { dataStays(a: string, d: string): void }).dataStays(appPath, dataPath);
    return [...obsidian.Notice.shown];
  };
  // No snapshot wrote it and it has no log: the map never lists it.
  assert.deepEqual(told("Apps/Weight.md", "Apps/Weight data.md"), ["Weight is deleted, but its data stays in Weight data. Bases, Dataview and search still count its rows."]);
  assert.deepEqual(told("Apps/Jar.md", "Apps/Jar data.md"), ["Jar is deleted, but its data stays in Jar data. Within 2 minutes, the automation map lists it under Data with no app, where you can move it to the trash."]);
  assert.deepEqual(told("Apps/Gone.md", "Apps/Gone data.md"), []);
});

test("data with no app: moving it to the trash takes the data note and its log folder together, and leaves what Gizmo didn't make", async () => {
  const { trashDataLeft } = await import("../src/vault-ops.ts");
  const vault = (paths: string[], marked: string[]) => {
    const trashed: string[] = [];
    const files = {
      marked: (path: string) => marked.includes(path) && paths.includes(path),
      children: (folder: string) => {
        const under = paths.filter((p) => p.startsWith(`${folder}/`) && !trashed.some((x) => p === x || p.startsWith(`${x}/`)));
        if (!under.length) return undefined;
        return [...new Set(under.map((p) => `${folder}/${p.slice(folder.length + 1).split("/")[0]}`))].map((path) => ({ path, folder: !paths.includes(path) }));
      },
      trash: async (path: string) => { trashed.push(path); },
    };
    return { files, trashed };
  };
  const log = ["Old/Gone data/log/d1mac000-2026-11.jsonl", "Old/Gone data/log/aaaa1111-2026-10 2.jsonl", "Old/Gone data/log/checkpoint-d1mac000.json", "Old/Gone data/log/base.json"];
  const both = vault(["Old/Gone data.md", ...log], ["Old/Gone data.md"]);
  assert.deepEqual(await trashDataLeft(both.files, "Old/Gone data.md"), ["Old/Gone data.md", "Old/Gone data"], "the folder above the log goes with it, as it holds nothing else");
  // The person's own note beside the log keeps the folder above it; a note with no snapshot mark stays.
  const mine = vault(["Old/Gone data.md", ...log, "Old/Gone data/Plan.md"], []);
  assert.deepEqual(await trashDataLeft(mine.files, "Old/Gone data.md"), ["Old/Gone data/log"]);
  // A file Gizmo didn't make in the log folder keeps the folder where it is.
  const odd = vault(["Old/Gone data.md", ...log, "Old/Gone data/log/notes.txt"], ["Old/Gone data.md"]);
  assert.deepEqual(await trashDataLeft(odd.files, "Old/Gone data.md"), ["Old/Gone data.md"]);
  assert.deepEqual(odd.trashed, ["Old/Gone data.md"]);
});

test("data with no app: a sync's copy of a kept data note isn't listed, as the app's own card offers it; a note that card wouldn't take for a copy still is", async () => {
  const copy = (ids: string[]) => ({ fm: { ...MARKED, "gizmo-ids": { habits: ids } } });
  const t = fakeBackground({
    "Apps/Habits.md": { fm: HABITS },
    "Apps/Habits data.md": { fm: MARKED },
    "Apps/Habits data (conflict iPhone 20261122-003047).md": copy(["r9"]),
    "Apps/Habits data.sync-conflict-20261122-003047-ABC1234.md": copy(["r1"]),
    "Apps/Habits data 2.md": copy(["r1"]),
    // Named as iCloud names a copy, but none of its rows is in the logs: it may be a note of its own.
    "Apps/Habits data 3.md": copy(["r9"]),
    // A copy of data no app keeps any more is data with no app too.
    "Old/Gone data 2.md": copy(["r1"]),
  });
  for (const data of ["Apps/Habits data.md", "Old/Gone data.md"]) t.f.others.set(logOf(data), LINE);
  await t.bg.start();
  assert.deepEqual(await leftIn(t), ["Apps/Habits data 3.md note", "Old/Gone data 2.md note", "Old/Gone data.md log"]);
});

test("data with no app: a marked data note with no log counts the rows it holds, and the trash confirm says them", async () => {
  const { document } = await import("./support/dom.ts");
  const { obsidian } = await import("./support/plugin.ts");
  const { MapView } = await import("../src/map-view.ts");
  const { Ledger } = await import("../src/ledger-store.ts");
  const fm = { ...MARKED, habits: [{ name: "Run" }, { name: "Walk" }] };
  const file = Object.assign(new obsidian.TFile(), { path: "Old/Jar data 3.md", stat: { mtime: 1000 } });
  const app = {
    vault: { getFileByPath: (p: string) => (p === file.path ? file : null), getFolderByPath: () => null },
    metadataCache: { getFileCache: (f: unknown) => (f === file ? { frontmatter: fm } : null) },
  };
  const ledger = new Ledger({
    filesIn: () => [], readFile: async () => "", append: async () => {}, writeFile: async () => {}, frontmatter: (p) => (p === file.path ? fm : undefined),
  }, () => "d1mac000", () => 0);
  const view = new MapView({} as never, { dataLayer: { ledger } } as never) as unknown as {
    app: unknown;
    leftSize(d: { dataPath: string; note: boolean; log: boolean }): Promise<{ rows: number }>;
    trashLeft(d: { dataPath: string; note: boolean; log: boolean }, rows: number): Promise<void>;
  };
  view.app = app;
  const d = { dataPath: file.path, note: true, log: false };
  const { rows } = await view.leftSize(d);
  assert.equal(rows, 2);
  // The confirm as Obsidian would open it, answered Cancel.
  const proto = obsidian.Modal.prototype as unknown as { open?: () => void };
  let asked: Element | undefined;
  proto.open = function (this: { titleEl: Element; contentEl: Element; onOpen(): void }) {
    this.titleEl = document.createElement("div");
    this.contentEl = document.createElement("div");
    this.onOpen();
    asked = this.contentEl;
    (this.contentEl.querySelector("button") as HTMLElement).click();
  };
  try {
    await view.trashLeft(d, rows);
  } finally {
    delete proto.open;
  }
  assert.deepEqual([...asked!.querySelectorAll("li")].map((li) => li.textContent), ["Jar data 3, with 2 rows"]);
  assert.equal(asked!.querySelector("p")?.textContent, "No app, kind or store key points at it any more. Your trash setting says where it goes, and you can bring it back from there.");
});
