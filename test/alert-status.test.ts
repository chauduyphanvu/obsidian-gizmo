import { document } from "./support/dom.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { watchStatus, whenText, type WatchFacts } from "../src/alert-status.ts";
import { AppController } from "../src/app.ts";
import { PRIORITY, type Beat } from "../src/device.ts";
import { buildMap } from "../src/map.ts";
import { checkPanel, panelIds, readSpec, type Panel } from "../src/spec.ts";
import { mountView } from "../src/views/common.ts";
import { viewDef, type PanelCtx } from "../src/views/registry.ts";
import { fakeBackground, fakeEnv } from "./support/fakes.ts";
// Loaded for its "obsidian" stand-in, which the map's view takes its classes from.
import { obsidian } from "./support/plugin.ts";

const { MapView } = await import("../src/map-view.ts");

// Why didn't it remind me: each alert and rhythm says, in plain lines, whether it is on, when and
// where it was last checked, how it tells, and what holds it back.

const NOW = new Date(2026, 11, 6, 12, 0);
const MIN = 60_000;
const at = (h: number, m = 0, day = 6) => new Date(2026, 11, day, h, m).getTime();
const settle = async (n = 6) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 10)); };
const text = (el: Element | null | undefined) => el?.textContent ?? "";

const MEDS = {
  app: "Log every dose",
  limit: 3,
  panels: [
    { view: "number", title: "Doses today", source: "doses", agg: "count", alert: ">= $this.limit", then: { app: "[[Inbox]]", do: "add" } },
    { view: "list", title: "Late", source: "doses", alert: { late: "yes" } },
  ],
  expect: [{ id: "morning-dose", every: "day", by: "10:00", source: "doses", say: "No morning dose by 10:00" }],
};
const spec = readSpec(MEDS, { path: "Apps/Meds.md" })!.spec!;
const ids = panelIds(spec.panels.map((ps) => ps.template));
const DOSES = `Apps/Meds.md\n${ids[0]}`;
const LATE = `Apps/Meds.md\n${ids[1]}`;
const RHYTHM = "Apps/Meds.md\nexpect:morning-dose";

const mac: Beat = { id: "mac", name: "Mac", host: "mac", priority: PRIORITY.desktop, seen: NOW.getTime() - MIN };
const phone: Beat = { id: "phone", name: "iPhone", host: "", priority: PRIORITY.phone, seen: NOW.getTime() - 5 * MIN };
const gizmod: Beat = { id: "gz1", name: "gizmod", host: "mac", priority: PRIORITY.gizmod, seen: NOW.getTime() - 2 * MIN };

function facts(over: Partial<WatchFacts> = {}): WatchFacts {
  return {
    path: "Apps/Meds.md", name: "Meds", spec, key: DOSES, state: "allowed",
    fired: [{ device: "mac", state: {} }], beats: [mac, phone], me: "mac", away: [], now: NOW,
    note: { limit: 3 }, reading: { on: true, shown: "4" }, checkedAt: at(11, 58),
    ...over,
  };
}

test("an alert says its condition and whether it holds now, when it was checked here, and how it tells", () => {
  const lines = watchStatus(facts());
  assert.deepEqual(lines.slice(0, 4), [
    "On when the value is >= 3; it is 4 now, so it is on.",
    `Checked here, on Mac, ${whenText(at(11, 58), NOW)}.`,
    "It tells you with a notice in Obsidian, on each device where Obsidian is open.",
    "When it turns on, the device that runs background work (Mac) runs “add” in Inbox.",
  ]);
  assert.equal(watchStatus(facts({ reading: { on: false, shown: "1" } }))[0], "On when the value is >= 3; it is 1 now, so it is off.");
  assert.equal(watchStatus(facts({ key: LATE, reading: { on: true, shown: "2 rows", matching: 2 } }))[0], "On for each row where late is yes; 2 rows match now, so it is on.");
  assert.equal(watchStatus(facts({ key: LATE, reading: { on: false, shown: "0 rows", matching: 0 } }))[0], "On for each row where late is yes; no row matches now, so it is off.");
  assert.equal(watchStatus(facts({ quiet: true }))[3], "On this computer gizmod tells you, so Obsidian here doesn't.");
  assert.equal(watchStatus(facts({ reading: { error: "can't reach api.example.com" } }))[0], "On when the value is >= 3; it can't be worked out now: can't reach api.example.com.");
});

test("what another device kept is said as of when that device was last heard from", () => {
  const lines = watchStatus(facts({ fired: [{ device: "mac", state: {} }, { device: "phone", state: { [`${DOSES}\ntold`]: { on: true } } }], checkedAt: undefined }));
  assert.ok(lines.includes("It hasn't been checked on this device yet."), lines.join("\n"));
  assert.ok(lines.includes(`On iPhone it was on, as of ${whenText(phone.seen, NOW)}.`), lines.join("\n"));
});

test("each thing that holds it back is one sentence; with nothing, it says so", () => {
  const hold = (over: Partial<WatchFacts>) => watchStatus(facts(over)).filter((l) => !l.startsWith("On ") && !l.startsWith("It tells") && !l.startsWith("When it") && !l.startsWith("Checked") && !l.startsWith("gizmod pushes"));
  assert.deepEqual(hold({ beats: [mac, gizmod] }), ["Nothing holds it back."]);
  assert.deepEqual(hold({}), ["While Obsidian is closed on every device, nothing checks it: no gizmod has been heard from."]);
  assert.deepEqual(hold({ beats: [mac, gizmod], state: "paused", fired: [{ device: "mac", state: { "Apps/Meds.md\npaused:": { paused: at(9), reason: "now asks to read Health" } } }] }), ["It is paused: it now asks to read Health. Open it to allow it."]);
  assert.deepEqual(hold({ beats: [mac, gizmod], state: "not-opened" }), ["It isn't allowed yet: open it once and select Allow."]);
  assert.deepEqual(hold({ beats: [mac, gizmod], state: "revoked" }), ["You revoked it: open it to allow it again."]);
  const violation = { panel: "Doses today", what: "doses", label: "private" as const, to: "a notice", cleared: "personal" as const };
  assert.deepEqual(hold({ beats: [mac, gizmod], state: "blocked", verdict: { violations: [violation], covered: [], asked: [], alertLabels: {}, answerLabels: {} } }),
    ["Your data policy stops its notice: Doses today: doses (private) → a notice (personal)."]);
  assert.deepEqual(hold({ beats: [mac, gizmod], note: {}, reading: { error: "alert reads $this.limit, and this note has no limit property: add it to the note's properties" } }),
    ["It reads $this.limit, and Meds has no limit property."]);
  const old = { ...gizmod, seen: NOW.getTime() - 3 * 3_600_000 };
  assert.deepEqual(hold({ beats: [mac, old] }), [
    `gizmod, which runs background work while it runs, was last heard from ${whenText(old.seen, NOW)}.`,
    `While Obsidian is closed on every device, nothing checks it: no gizmod has been heard from since ${whenText(old.seen, NOW)}.`,
  ]);
  assert.deepEqual(hold({ beats: [{ ...mac, left: true }, { ...gizmod, left: true }], me: "mac" }), [
    "Background work is off on every device: each one quit Obsidian or turned Gizmo off.",
    `While Obsidian is closed on every device, nothing checks it: no gizmod has been heard from since ${whenText(gizmod.seen, NOW)}.`,
  ]);
});

test("gizmod says whether it pushes; Obsidian says that gizmod does when its topic is set", () => {
  const pushes = (over: Partial<WatchFacts>) => watchStatus(facts(over)).filter((l) => l.startsWith("gizmod"));
  assert.deepEqual(pushes({ beats: [mac, gizmod] }), ["gizmod pushes it to your phone while gizmod runs background work, if its ntfy topic is set."]);
  assert.deepEqual(pushes({ beats: [mac, gizmod], me: "gz1", push: true }), ["gizmod pushes it to your phone through ntfy while gizmod runs background work."]);
  assert.deepEqual(pushes({ beats: [mac, gizmod], me: "gz1", push: false }), ["gizmod pushes nothing to your phone: its ntfy topic (GIZMOD_NTFY_URL) isn't set."]);
  assert.deepEqual(pushes({ beats: [mac, phone] }), [], "no gizmod, no word of one");
});

test("a rhythm says when the next one is due or that it was missed, how far it was decided, and away days that cover now", () => {
  const rhythm = (over: Partial<WatchFacts>) => watchStatus(facts({ key: RHYTHM, reading: undefined, checkedAt: undefined, beats: [mac, gizmod], ...over }));
  const tomorrow = whenText(at(10, 0, 7), NOW);
  const today = whenText(at(10), NOW);
  assert.deepEqual(rhythm({ rows: [] }).slice(0, 2), [
    "Expects a row of doses by 10:00 each day.",
    `Missed: no row came by ${today}. The next is due ${tomorrow}.`,
  ]);
  assert.equal(rhythm({ rows: [{ at: "2026-12-06T09:12" }] })[1], `The one due ${today} is done; the next is due ${tomorrow}.`);
  assert.equal(rhythm({ rows: [], now: new Date(2026, 11, 6, 8, 0) })[1], `The one due ${whenText(at(10), new Date(2026, 11, 6, 8, 0))} has no row yet.`);
  const decided = rhythm({ rows: [], fired: [{ device: "mac", state: {} }, { device: "gz1", state: { [RHYTHM]: { decided: at(10), since: at(9, 0, 1) } } }] });
  assert.ok(decided.includes(`gizmod decided it up to ${today}, as of ${whenText(gizmod.seen, NOW)}.`), decided.join("\n"));
  assert.ok(rhythm({ rows: [] }).includes("No device has decided it yet."));
  const tells = rhythm({ rows: [] }).filter((l) => l.startsWith("When one"));
  assert.deepEqual(tells, ["When one is missed, the device that runs background work (gizmod) tells you with a notice."]);
  const away = rhythm({ rows: [], away: [{ from: at(0, 0, 5), to: at(0, 0, 9), apps: ["Apps/Meds.md"] }] });
  assert.ok(away.includes("Away until Dec 8: a window in away days is neither met nor missed, so no miss is told."), away.join("\n"));
  assert.equal(away[1], `The one due ${today} falls in away days; the next is due ${tomorrow}.`);
  assert.ok(!rhythm({ rows: [], away: [{ from: at(0, 0, 5), to: at(0, 0, 9), apps: ["Apps/Other.md"] }] }).some((l) => l.startsWith("Away")), "another app's away days");
});

test("the background works out an alert's status from what it evaluates now and what it kept", async () => {
  const t = fakeBackground({
    "Apps/Meds.md": { fm: MEDS },
    "Apps/Meds data.md": { fm: { doses: [{ at: "2026-11-18T08:00" }, { at: "2026-11-18T09:00" }, { at: "2026-11-18T10:00" }, { at: "2026-11-18T11:00", late: "yes" }] } },
    "Apps/Inbox.md": { fm: { app: "Inbox", panels: [{ view: "form", fields: { task: "text" }, save: "tasks", shortcut: "add" }] } },
  });
  await t.bg.start();
  await settle();
  const summary = t.bg.list().find((a) => a.path === "Apps/Meds.md")!;
  assert.deepEqual(summary.watches?.map((w) => [w.key, w.title, w.kind]), [[DOSES, "Doses today", "alert"], [LATE, "Late", "alert"], [RHYTHM, "No morning dose by 10:00", "rhythm"]]);
  assert.deepEqual(buildMap(t.bg.list(), {}, [], []).apps.find((a) => a.path === "Apps/Meds.md")!.watches, [
    { key: DOSES, line: "When “Doses today” turns true, runs “add” in Inbox" },
    { key: LATE, line: "Tells you when “Late” turns true" },
    { key: RHYTHM, line: "Tells you when a rhythm is missed: “No morning dose by 10:00”" },
  ]);
  const lines = await t.bg.watchStatus("Apps/Meds.md", DOSES, { state: "allowed", beats: [mac], me: "mac", others: [] });
  assert.equal(lines?.[0], "On when the value is >= 3; it is 4 now, so it is on.");
  assert.match(lines?.[1] ?? "", /^Checked here, on Mac, /);
  const rows = await t.bg.watchStatus("Apps/Meds.md", LATE, { state: "allowed", beats: [mac], me: "mac", others: [] });
  assert.equal(rows?.[0], "On for each row where late is yes; 1 row matches now, so it is on.");
  assert.equal(await t.bg.watchStatus("Apps/Meds.md", "Apps/Meds.md\nnope", { state: "allowed", beats: [mac], me: "mac", others: [] }), undefined);
  t.bg.stop();
});

test("an app that isn't allowed reads nothing for its status: its condition is said, not worked out", async () => {
  const fm = { app: "Kp", panels: [{ view: "number", title: "Kp now", source: "https://example.com/kp.json", field: "kp", alert: ">= 5" }] };
  const t = fakeBackground({ "Apps/Kp.md": { fm } });
  t.denied.add("Apps/Kp.md");
  await t.bg.start();
  await settle();
  const key = `Apps/Kp.md\n${panelIds(readSpec(fm, { path: "Apps/Kp.md" })!.spec!.panels.map((ps) => ps.template))[0]}`;
  const lines = await t.bg.watchStatus("Apps/Kp.md", key, { state: "not-opened", beats: [mac], me: "mac", others: [] });
  assert.deepEqual(lines?.slice(0, 2), ["On when the value is >= 5.", "It hasn't been checked on this device yet."]);
  assert.deepEqual(t.f.requests, []);
  t.bg.stop();
});

test("on the map, each alert's and rhythm's line has Status, which opens its lines with what the other devices kept", async () => {
  const t = fakeBackground({
    "Apps/Meds.md": { fm: MEDS },
    "Apps/Meds data.md": { fm: { doses: [] } },
    "Apps/Inbox.md": { fm: { app: "Inbox", panels: [{ view: "form", fields: { task: "text" }, save: "tasks", shortcut: "add" }] } },
  });
  await t.bg.start();
  await settle();
  const kept = { "gizmo/triggers/mac.json": JSON.stringify({ v: 2, fired: {} }), "gizmo/triggers/phone.json": JSON.stringify({ v: 2, fired: { [`${DOSES}\ntold`]: { on: true } } }) };
  const adapter = {
    exists: async (p: string) => p === "gizmo/triggers",
    list: async () => ({ files: Object.keys(kept), folders: [] }),
    read: async (p: string) => kept[p as keyof typeof kept],
  };
  const plugin = {
    background: t.bg, activity: { list: async () => [] }, store: { grants: {} }, lenses: { lenses: () => [] }, policyPending: () => false,
    device: { id: "mac" }, beat: { beats: [mac, phone] }, app: { vault: { adapter } }, manifest: { dir: "gizmo" },
  };
  const view = new MapView({} as never, plugin as never);
  const el = document.body.createDiv();
  Object.assign(view, { contentEl: el });
  await (view as unknown as { draw(): Promise<void> }).draw();
  const lines = [...el.querySelectorAll(".gz-map-acts li")].filter((li) => text(li.querySelector("button")) === "Status");
  assert.deepEqual(lines.map((li) => text(li.querySelector("span"))), [
    "When “Doses today” turns true, runs “add” in Inbox",
    "Tells you when “Late” turns true",
    "Tells you when a rhythm is missed: “No morning dose by 10:00”",
  ]);

  const proto = obsidian.Modal.prototype as unknown as { open?: () => void };
  let shown: { title: string; lines: string[] } | undefined;
  proto.open = function (this: { titleEl: HTMLElement; contentEl: HTMLElement; onOpen(): void }) {
    this.titleEl = document.createElement("div");
    this.contentEl = document.createElement("div");
    this.onOpen();
    const box = this.contentEl;
    void settle().then(() => { shown = { title: text(this.titleEl), lines: [...box.querySelectorAll("li")].map(text) }; });
  };
  try {
    (lines[0].querySelector("button") as HTMLElement).click();
    await settle(10);
  } finally {
    delete proto.open;
  }
  assert.equal(shown?.title, "Status of “Doses today” in Meds");
  assert.equal(shown?.lines[0], "On when the value is >= 3; it is 0 now, so it is off.");
  assert.ok(shown?.lines.includes(`On iPhone it was on, as of ${whenText(phone.seen, new Date(2026, 10, 18, 12, 0))}.`), shown?.lines.join("\n"));
  assert.ok(shown?.lines.includes("It isn't allowed yet: open it once and select Allow."), shown?.lines.join("\n"));
  el.remove();
  t.bg.stop();
});

test("view: alerts has Status on each alert where the feed can open it", async () => {
  const asked: string[] = [];
  const t = fakeEnv({ "Apps/Attention.md": { fm: { app: "Attention", view: "alerts", title: "Needs attention" } } });
  t.env.alerts = {
    list: () => [{ appPath: "Apps/Meds.md", key: DOSES, app: "Meds", title: "Doses today", text: "4" }],
    subscribe: () => () => {},
    status: (item) => { asked.push(item.key); },
  };
  const root = document.body.createDiv();
  const app = new AppController(root, "Apps/Attention.md", t.env);
  app.load();
  await settle();
  const button = root.querySelector(".gz-alerts li button") as HTMLElement | null;
  assert.equal(text(button), "Status");
  button!.click();
  assert.deepEqual(asked, [DOSES]);
  app.dispose();
  root.remove();
});

test("the line under a panel that says its alert is on opens the alert's status", () => {
  const { panel } = checkPanel({ view: "number", title: "Doses today", source: "s", agg: "count", alert: ">= 3" }, true);
  let asked = 0;
  const draw = (alertStatus?: () => void) => {
    const el = document.createElement("div");
    const ctx = { now: NOW, width: () => 600, place: () => ({ role: "answer", slot: "headline" }), ...(alertStatus && { alertStatus }) } as unknown as PanelCtx;
    mountView(viewDef("number")!, el, panel as Panel, ctx, "k").update([{}, {}, {}]);
    return el.querySelector(".gz-ans-status") as HTMLElement;
  };
  const line = draw(() => { asked++; });
  assert.equal(text(line), "The alert is on");
  assert.equal(line.getAttribute("role"), "button");
  line.click();
  line.dispatchEvent(Object.assign(new window.Event("keydown", { cancelable: true }), { key: "Enter" }));
  assert.equal(asked, 2);
  assert.ok(!draw().getAttribute("role"), "nothing to open where the app isn't in its own tab");
});

test("in an app's own tab, its alert's line opens that alert's status by its key", async () => {
  const fm = { app: "Meds", limit: 3, panels: [{ view: "number", title: "Doses today", source: "doses", agg: "count", alert: ">= $this.limit" }, { view: "list", source: "doses" }] };
  const id = panelIds(readSpec(fm, { path: "Apps/Meds.md" })!.spec!.panels.map((ps) => ps.template))[0];
  const t = fakeEnv({ "Apps/Meds.md": { fm }, "Apps/Meds data.md": { fm: { doses: [{ n: 1 }, { n: 2 }, { n: 3 }] } } });
  const asked: [string, string][] = [];
  t.env.alertStatus = (appPath, key) => { asked.push([appPath, key]); };
  const root = document.body.createDiv();
  const app = new AppController(root, "Apps/Meds.md", t.env);
  app.load();
  await settle();
  const line = root.querySelector(".gz-ans-status") as HTMLElement | null;
  assert.equal(text(line), "The alert is on");
  line!.click();
  assert.deepEqual(asked, [["Apps/Meds.md", `Apps/Meds.md\n${id}`]]);
  app.dispose();
  root.remove();
});
