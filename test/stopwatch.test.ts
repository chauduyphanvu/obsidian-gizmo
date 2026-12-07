import { document } from "./support/dom.ts";
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { undoEntry, undoMessage } from "../src/activity.ts";
import { AppController } from "../src/app.ts";
import { findRenames } from "../src/app-cards.ts";
import { checkPanel, readSpec, type Panel } from "../src/spec.ts";
import { permissionsOf } from "../src/permissions.ts";
import { timer } from "../src/views/timer.ts";
import type { PanelCtx, SessionAct } from "../src/views/registry.ts";
import { runningText, sidebarModel } from "../src/sidebar.ts";
import type { VaultMap } from "../src/map.ts";
import { fakeBackground, fakeEnv, listsIn, savedAt } from "./support/fakes.ts";
import { stampOf, toTime } from "../src/time.ts";

// A timer without minutes is a stopwatch: Start saves an open row into the list it saves to, Stop
// logs the minutes on that row. The session lives in the ledger, not in memory, and nothing counts
// it until it stops.

const APP = "Apps/W.md";
const DATA = "Apps/W data.md";
const settle = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 10)); };
const text = (el: Element | null | undefined) => el?.textContent ?? "";
const click = (el: Element) => el.dispatchEvent(new window.Event("click", { bubbles: true, cancelable: true }));
const NOW = new Date(2026, 10, 18, 12, 0);
/** A session's start as Start stamps it, to the second. */
const startedAt = (local: string) => stampOf(new Date(toTime(local)!), true);

const started: { dispose(): void }[] = [];
afterEach(() => {
  for (const s of started.splice(0)) s.dispose();
});

/** APP in its own tab with Undo, its clock at `now` until a test moves it. */
function open(fm: Record<string, unknown>, notes: Parameters<typeof fakeEnv>[0] = {}) {
  const t = fakeEnv({ [APP]: { fm }, ...notes });
  let now = NOW;
  t.env.now = () => now;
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
  const panel = (title: string) => [...root.querySelectorAll(".gz-panel")].find((p) => text(p.querySelector(".gz-title")).split(" · ")[0] === title) as HTMLElement;
  const button = (title: string, label: string) => [...panel(title).querySelectorAll("button")].find((b) => text(b) === label);
  const under = (title: string) => {
    const next = panel(title).nextElementSibling;
    return next?.classList.contains("gz-addline-under") ? next : null;
  };
  const list = (key: string) => (listsIn(t.f.files.get(DATA)?.fm)?.[key] ?? []) as Record<string, unknown>[];
  const at = (minutes: number) => { now = new Date(NOW.getTime() + minutes * 60_000); };
  return { ...t, root, panel, button, under, list, at };
}

const PRACTICE = (extra: Record<string, unknown> = {}) => ({
  app: "W",
  panels: [
    { view: "timer", title: "Practice", save: "practice", ...extra },
    { view: "number", title: "Total", source: "practice", field: "minutes", agg: "sum" },
    { view: "number", title: "Sessions", source: "practice", agg: "count" },
  ],
});

test("a timer without minutes counts up from 0:00, and from the start of the session it finds running", () => {
  const sessions: SessionAct[] = [];
  const ctx = {
    now: NOW, width: () => 300, session: async (_p: Panel, act: SessionAct) => { sessions.push(act); },
  } as unknown as PanelCtx;
  const p = checkPanel({ view: "timer", title: "Practice", save: "practice" }, true).panel!;
  const el = document.createElement("div");
  const handle = timer.mount(el, p, ctx, "k");
  handle.update([{ at: savedAt("2026-11-17T09:00"), minutes: 30 }]);
  assert.equal(text(el.querySelector(".gz-clock")), "0:00");
  assert.deepEqual([...el.querySelectorAll("button")].map(text), ["Start"]);
  click(el.querySelector("button")!);
  handle.update([{ at: savedAt("2026-11-17T09:00"), minutes: 30 }, { at: savedAt("2026-11-18T11:15"), running: true }]);
  assert.equal(text(el.querySelector(".gz-clock")), "45:00");
  assert.deepEqual([...el.querySelectorAll("button")].map(text), ["Stop"]);
  handle.update([{ at: savedAt("2026-11-18T10:30"), running: true }]);
  assert.equal(text(el.querySelector(".gz-clock")), "1:30:00");
  handle.destroy?.();
  assert.deepEqual(sessions, ["start"]);
});

test("Start saves an open row at the time it started, and Undo takes it back", async () => {
  const t = open(PRACTICE());
  await settle();
  click(t.button("Practice", "Start")!);
  await settle();
  assert.deepEqual(t.list("practice").map((r) => ({ ...r })), [{ at: startedAt("2026-11-18T12:00"), running: true }]);
  assert.equal(text(t.under("Practice")?.querySelector(".gz-notice-text")), "Started the timer");
  assert.ok(t.button("Practice", "Stop"), "the timer shows its session running");
  click(t.under("Practice")!.querySelector("button.gz-undo")!);
  await settle();
  assert.deepEqual(t.list("practice"), []);
  assert.ok(t.button("Practice", "Start"));
});

test("Stop sets the minutes on the open row and takes the mark off, and Undo opens it again", async () => {
  const t = open(PRACTICE());
  await settle();
  click(t.button("Practice", "Start")!);
  await settle();
  t.at(41.6);
  click(t.button("Practice", "Stop")!);
  await settle();
  assert.deepEqual(t.list("practice").map((r) => ({ ...r })), [{ at: startedAt("2026-11-18T12:00"), minutes: 42 }]);
  assert.equal(text(t.under("Practice")?.querySelector(".gz-notice-text")), "Logged 42 minutes");
  assert.equal(text(t.panel("Total").querySelector(".gz-big")), "42");
  assert.equal(text(t.panel("Practice").querySelector(".gz-clock")), "0:00");
  click(t.under("Practice")!.querySelector("button.gz-undo")!);
  await settle();
  assert.deepEqual(t.list("practice").map((r) => ({ ...r })), [{ at: startedAt("2026-11-18T12:00"), running: true }]);
  assert.ok(t.button("Practice", "Stop"), "the session runs again");
});

test("a session keeps the second it started: its clock starts at 0:00, and Stop counts from then", async () => {
  const t = open(PRACTICE());
  await settle();
  t.at(40 / 60);
  click(t.button("Practice", "Start")!);
  await settle();
  assert.match(String(t.list("practice")[0].at), /^2026-11-18T12:00:40[+-]\d\d:\d\d$/);
  assert.equal(text(t.panel("Practice").querySelector(".gz-clock")), "0:00");
  t.at(110 / 60);
  click(t.button("Practice", "Stop")!);
  await settle();
  assert.equal(t.list("practice")[0].minutes, 1, "70 seconds, not the 110 since the start of the minute it began in");
});

test("a session stopped within a minute logs 1 minute", async () => {
  const t = open(PRACTICE());
  await settle();
  click(t.button("Practice", "Start")!);
  await settle();
  t.at(0.2);
  click(t.button("Practice", "Stop")!);
  await settle();
  assert.equal(t.list("practice")[0].minutes, 1);
  assert.equal(text(t.under("Practice")?.querySelector(".gz-notice-text")), "Logged 1 minute");
});

test("an open row counts in no sum and no count over its list", async () => {
  const t = open(PRACTICE(), { [DATA]: { fm: { practice: [
    { at: savedAt("2026-11-17T09:00"), minutes: 30 },
    { at: savedAt("2026-11-18T11:00"), running: true },
  ] } } });
  await settle();
  assert.equal(text(t.panel("Total").querySelector(".gz-big")), "30");
  assert.equal(text(t.panel("Sessions").querySelector(".gz-big")), "1");
  assert.equal(text(t.panel("Practice").querySelector(".gz-clock")), "1:00:00", "the timer itself sees its session");
});

test("a session started elsewhere shows running here, and this device's Stop logs it", async () => {
  // As a row another device saved arrives: the session is the row, so whichever device shows it can stop it.
  const t = open(PRACTICE(), { [DATA]: { fm: { practice: [{ at: savedAt("2026-11-18T11:20"), running: true }] } } });
  await settle();
  assert.equal(text(t.panel("Practice").querySelector(".gz-clock")), "40:00");
  click(t.button("Practice", "Stop")!);
  await settle();
  assert.deepEqual(t.list("practice").map((r) => ({ ...r })), [{ at: savedAt("2026-11-18T11:20"), minutes: 40 }]);
});

test("row: may put the minutes in another field with {elapsed}, and two stopwatches on one list each find their own session", async () => {
  const t = open({
    app: "W",
    panels: [
      { view: "timer", title: "Piano", save: "practice", row: { what: "piano", value: "{elapsed}" } },
      { view: "timer", title: "Guitar", save: "practice", row: { what: "guitar", value: "{elapsed}" } },
    ],
  });
  await settle();
  click(t.button("Piano", "Start")!);
  await settle();
  assert.deepEqual(t.list("practice").map((r) => ({ ...r })), [{ what: "piano", at: startedAt("2026-11-18T12:00"), running: true }]);
  assert.ok(t.button("Guitar", "Start"), "the other stopwatch's session isn't running");
  t.at(25);
  click(t.button("Piano", "Stop")!);
  await settle();
  assert.deepEqual(t.list("practice").map((r) => ({ ...r })), [{ what: "piano", at: startedAt("2026-11-18T12:00"), value: 25 }]);
});

test("a session left running more than 12 hours asks whether it still is, with Stop and Discard; Discard deletes it, with Undo", async () => {
  const t = open(PRACTICE(), { [DATA]: { fm: { practice: [{ at: savedAt("2026-11-17T21:30"), running: true }] } } });
  await settle();
  assert.equal(text(t.panel("Practice").querySelector(".gz-timer-stale")), "Still running since Tue Nov 17, 21:30?");
  assert.ok(!t.panel("Practice").querySelector(".gz-clock"));
  assert.deepEqual([...t.panel("Practice").querySelectorAll("button")].map(text), ["Stop", "Discard"]);
  click(t.button("Practice", "Discard")!);
  await settle();
  assert.deepEqual(t.list("practice"), []);
  assert.equal(text(t.under("Practice")?.querySelector(".gz-notice-text")), "Discarded the session");
  click(t.under("Practice")!.querySelector("button.gz-undo")!);
  await settle();
  assert.equal(t.list("practice").length, 1);
  assert.equal(t.list("practice")[0].running, true);
});

test("a stopwatch saving to a kind asks to change its rows, keeps its session there, and the kind's table leaves it out until Stop", async () => {
  const t = open({
    app: "W",
    panels: [
      { view: "timer", title: "Practice", save: "[[Session]]", row: { what: "piano" } },
      { view: "table", title: "Sessions", source: "[[Session]]", columns: ["what", "minutes"] },
    ],
  }, { "Kinds/Session.md": { fm: { kind: "session", fields: { what: "text", minutes: "number" } } } });
  await settle();
  const spec = readSpec(t.f.files.get(APP)!.fm, { path: APP, notes: t.env.notes })!.spec!;
  assert.deepEqual(permissionsOf(spec, APP), ["kind-write:Kinds/Session.md", "kind:Kinds/Session.md"]);
  const kindRows = () => (listsIn(t.f.files.get("Kinds/Session data.md")?.fm)?.session ?? []) as Record<string, unknown>[];
  click(t.button("Practice", "Start")!);
  await settle();
  assert.deepEqual(kindRows().map((r) => ({ ...r })), [{ what: "piano", at: startedAt("2026-11-18T12:00"), running: true }]);
  assert.equal(t.panel("Sessions").querySelectorAll("tbody tr").length, 0);
  t.at(30);
  click(t.button("Practice", "Stop")!);
  await settle();
  assert.deepEqual(kindRows().map((r) => ({ ...r })), [{ what: "piano", at: startedAt("2026-11-18T12:00"), minutes: 30 }]);
  assert.equal(t.panel("Sessions").querySelectorAll("tbody tr").length, 1);
});

test("a session running isn't taken for a renamed field: running is Gizmo's own, and a stopwatch's save target can't declare it", async () => {
  const fm = {
    app: "W",
    data: { sessions: { source: "sessions", fields: { minutes: "number" } } },
    panels: [{ view: "timer", title: "Practice", save: "sessions" }, { view: "table", title: "Log", source: "sessions" }],
  };
  const spec = readSpec(fm, { path: APP })!.spec!;
  const open = new Map([["sessions", { rows: [{ at: "2026-11-18T12:00", running: true }] }]]);
  assert.deepEqual(findRenames(spec, open, {}), []);
  // A row of a list nothing times may still have a field once called running.
  const plain = readSpec({ app: "W", panels: [{ view: "form", title: "Add", fields: { distance: "number" }, save: "runs" }] }, { path: APP })!.spec!;
  assert.deepEqual(findRenames(plain, new Map([["runs", { rows: [{ at: "2026-11-18T12:00", running: 5 }] }]]), {}).map((r) => [r.kind, r.from]), [["field", "running"]]);

  const declared = { ...fm, data: { sessions: { source: "sessions", fields: { minutes: "number", running: "checkbox" } } } };
  assert.deepEqual(readSpec(declared, { path: APP })!.errors, ['panel 1: a stopwatch keeps "running" on its session; give that field of sessions another name']);
  const notes = { resolve: (link: string) => (link === "Session" ? "Kinds/Session.md" : undefined), frontmatter: () => ({ kind: "session", fields: { running: "text" } }) };
  assert.deepEqual(readSpec({ app: "W", panels: [{ view: "timer", save: "[[Session]]" }] }, { path: APP, notes })!.errors, ['panel 1: a stopwatch keeps "running" on its session; give that field of [[Session]] another name']);
});

test("the checker: a timer without minutes needs save, to a list or a kind, and does nothing a countdown does at its end", () => {
  const errors = (raw: Record<string, unknown>) => checkPanel(raw, true).errors;
  assert.deepEqual(errors({ view: "timer" }), ["a timer without minutes needs save:, where it logs what it timed"]);
  assert.deepEqual(errors({ view: "timer", save: "Sessions/" }), ["a timer without minutes saves to a list or a kind, not a folder"]);
  assert.deepEqual(errors({ view: "timer", save: "practice", notify: "Done" }), ['"notify" works on a timer with minutes']);
  assert.deepEqual(errors({ view: "timer", minutes: 0 }), ["minutes must be more than 0"]);
  assert.deepEqual(errors({ view: "timer", save: "practice" }), []);
  assert.deepEqual(errors({ view: "timer", minutes: 25, append: "Daily" }), []);
});

test("the sidebar reads a stopwatch's session from the list it saves to, so one running in a closed app shows on its app's line", async () => {
  await import("./support/plugin.ts");
  const { HomeView } = await import("../src/sidebar-view.ts");
  const t = fakeBackground({
    "Apps/Practice.md": { fm: { app: "P", panels: [{ view: "timer", title: "Piano", save: "practice" }, { view: "timer", title: "Tea", minutes: 3 }] } },
    "Apps/Practice data.md": { fm: { practice: [{ at: savedAt("2026-11-18T11:18"), running: true }] } },
    "Apps/Idle.md": { fm: { app: "I", panels: [{ view: "timer", title: "Run", save: "runs" }] } },
  });
  await t.bg.start();
  const listening = new Set<() => void>();
  const plugin = { background: t.bg, dataLayer: { subscribe: (_deps: Set<string>, cb: () => void) => { listening.add(cb); return () => void listening.delete(cb); } } };
  const view = new HomeView({} as never, plugin as never);
  const map = { apps: ["Practice", "Idle"].map((name) => ({ path: `Apps/${name}.md`, name, state: "allowed", dataPath: `Apps/${name} data.md` })), embeds: [], lenses: [] };
  const running = await (view as unknown as { running(map: unknown): Promise<Map<string, string>> }).running(map);
  assert.deepEqual([...running.keys()], ["Apps/Practice.md"]);
  assert.match(running.get("Apps/Practice.md")!, /^Piano · running \d+:\d\d$/);
  assert.equal(listening.size, 1, "a new row in those lists draws the sidebar again");
  await view.onClose();
  assert.equal(listening.size, 0);
});

test("the sidebar says a stopwatch running on its app's line, in place of its headline", () => {
  const since = new Date(2026, 10, 18, 11, 18).getTime();
  assert.equal(runningText("Practice", since, NOW.getTime()), "Practice · running 0:42");
  assert.equal(runningText("Practice", since - 3_600_000, NOW.getTime()), "Practice · running 1:42");
  const map = { apps: [{ path: APP, name: "W", state: "allowed" }] } as unknown as VaultMap;
  const model = sidebarModel(map, [], new Map([[APP, "42 minutes"]]), new Map(), new Map([[APP, "Practice · running 0:42"]]));
  assert.equal(model.apps[0].headline, "Practice · running 0:42");
  assert.equal(sidebarModel(map, [], new Map([[APP, "42 minutes"]])).apps[0].headline, "42 minutes");
});
