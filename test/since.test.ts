import { document } from "./support/dom.ts";
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { AppController } from "../src/app.ts";
import { SinceLine } from "../src/app-since.ts";
import { eventId, type LedgerEvent } from "../src/ledger.ts";
import { Ledger } from "../src/ledger-store.ts";
import { arrivals, Since, sinceText, type Namer } from "../src/since.ts";
import { fakeEnv } from "./support/fakes.ts";

const HOUR = 3_600_000;
/** A local time; the fakes' day is Wednesday 18 November 2026. */
const at = (y: number, m: number, d: number, h = 0, min = 0) => new Date(y, m - 1, d, h, min).getTime();
const stamp = (t: number, n = 0) => `${new Date(t).toISOString()}/${n}`;
const settle = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 10)); };
const text = (el: Element | null | undefined) => el?.textContent ?? "";

const MARK = at(2026, 11, 17, 18, 2);
const NOW = at(2026, 11, 18, 12);
let n = 0;
const add = (d: string, t: number, l: string, v: Record<string, unknown>): LedgerEvent => ({ t: stamp(t, ++n), d, op: "add", l, row: `r${n}`, v });

const names = (files: Record<string, string> = {}): Namer => ({
  me: "mac",
  deviceName: (id) => ({ phone: "your phone", gizmod: "gizmod" } as Record<string, string>)[id],
  files: new Map(Object.entries(files)),
});

test("what came since the mark is counted by where it came from: a device, a member, a file read in, record's samples; this device's own rows and those before the mark don't count", () => {
  const imported = add("mac", MARK + HOUR, "spend", { amount: 4, line: "attested" });
  const events = [
    add("phone", MARK - HOUR, "spend", { amount: 1 }),
    add("phone", MARK + HOUR, "spend", { amount: 2 }),
    add("phone", MARK + 2 * HOUR, "spend", { amount: 3 }),
    add("mac", MARK + HOUR, "spend", { amount: 9, by: "Sam", writer: "k1", line: "attested" }),
    imported,
    add("mac", MARK + 3 * HOUR, "spend", { amount: 5, line: "attested" }),
    add("mac", MARK + 3 * HOUR, "spend", { amount: 6 }),
    add("gizmod", MARK + 4 * HOUR, "kp", { kp: 3 }),
    add("mac", MARK + 5 * HOUR, "kp", { kp: 4 }),
    add("phone", NOW + HOUR, "spend", { amount: 7 }),
  ];
  const a = arrivals([{ events, recorded: ["kp"] }], MARK, NOW, names({ [eventId(imported)]: "Checking 2026-11.csv" }));
  assert.deepEqual([...a.from], [["your phone", 2], ["Sam", 1], ["Checking 2026-11.csv", 1], ["a file", 1]]);
  assert.equal(a.samples, 2);
  assert.equal(a.rows.size, 7);
  assert.ok(!a.rows.has(events[0].op === "add" ? events[0].row : ""), "before the mark");
  assert.ok(!a.rows.has(events[6].op === "add" ? events[6].row : ""), "this device's own");
});

test("a row taken out or undone since, or set aside as it came, isn't counted", () => {
  const kept = add("phone", MARK + HOUR, "spend", { amount: 1 });
  const gone = add("phone", MARK + HOUR, "spend", { amount: 2 });
  const undone = add("phone", MARK + HOUR, "spend", { amount: 3 });
  const events: LedgerEvent[] = [
    kept, gone, undone,
    add("mac", MARK + HOUR, "spend", { amount: 4, by: "Sam", writer: "k1", line: "dismissed" }),
    { t: stamp(MARK + 2 * HOUR), d: "phone", op: "del", l: "spend", row: gone.op === "add" ? gone.row : "" },
    { t: stamp(MARK + 2 * HOUR, 1), d: "phone", op: "undo", ev: [eventId(undone)] },
  ];
  const a = arrivals([{ events, recorded: [] }], MARK, NOW, names());
  assert.deepEqual([...a.from], [["your phone", 1]]);
});

test("a row set aside after it came, as Not mine does, isn't counted; one set aside and then put back is", () => {
  const mine = add("mac", MARK + HOUR, "spend", { amount: 4, line: "attested" });
  const notMine = add("mac", MARK + HOUR, "spend", { amount: 5, line: "attested" });
  const back = add("mac", MARK + HOUR, "spend", { amount: 6, line: "attested" });
  const set = (t: number, e: LedgerEvent, v: unknown, from: unknown): LedgerEvent => ({ t: stamp(t, ++n), d: "mac", op: "set", l: "spend", row: e.op === "add" ? e.row : "", f: "line", v, from });
  const events = [mine, notMine, back, set(MARK + 2 * HOUR, notMine, "dismissed", "attested"), set(MARK + 2 * HOUR, back, "dismissed", "attested"), set(MARK + 3 * HOUR, back, "attested", "dismissed")];
  const a = arrivals([{ events, recorded: [] }], MARK, NOW, names({ [eventId(mine)]: "Savings.csv", [eventId(notMine)]: "Savings.csv", [eventId(back)]: "Savings.csv" }));
  assert.deepEqual([...a.from], [["Savings.csv", 2]]);
});

test("the line names three sources, counts the rest's rows together, and says the mark as today's time, this week's day, or a date", () => {
  const a = { from: new Map([["Sam", 3], ["Checking 2026-11.csv", 14], ["your phone", 2], ["Ana", 1], ["gizmod", 4]]), samples: 12, rows: new Set<string>() };
  assert.equal(sinceText(a, MARK, new Date(NOW)), "Since Tue 18:02: 3 from Sam, 14 from Checking 2026-11.csv, 2 from your phone and 17 more");
  const one = { from: new Map(), samples: 12, rows: new Set<string>() };
  assert.equal(sinceText(one, at(2026, 11, 18, 8, 5), new Date(NOW)), "Since 08:05: 12 samples");
  assert.equal(sinceText(one, at(2026, 11, 2, 9), new Date(NOW)), "Since Nov 2: 12 samples");
  assert.equal(sinceText(one, at(2025, 12, 30, 9), new Date(NOW)), "Since Dec 30, 2025: 12 samples");
  assert.equal(sinceText({ from: new Map(), samples: 0, rows: new Set() }, MARK, new Date(NOW)), undefined);
});

const APP = "Apps/Chores.md";
const DATA = "Apps/Chores data.md";
const CHORES = {
  app: "Chores",
  panels: [
    { view: "number", title: "Open chores", source: "chores", agg: "count" },
    { view: "form", title: "Add", fields: { task: "text" }, save: "chores" },
    { view: "table", title: "Chores", source: "chores", columns: ["task", "who"], edit: ["who"] },
  ],
};
const started: AppController[] = [];
afterEach(() => { for (const c of started.splice(0)) c.dispose(); });

/** Chores, with Since on a marks file in memory, a clock to move, and two other writers on the same synced files: the phone and this device by another hand. */
function chores(fm: Record<string, unknown> = CHORES) {
  const t = fakeEnv({ [APP]: { fm } });
  const clock = { now: NOW };
  t.env.now = () => new Date(clock.now);
  const io = {
    filesIn: (f: string) => t.f.host.filesIn!(f), readFile: (p: string) => t.f.host.readFile(p), append: (p: string, s: string) => t.f.host.append!(p, s),
    writeFile: (p: string, s: string) => t.f.host.writeFile!(p, s), frontmatter: (p: string) => t.f.host.frontmatter(p),
  };
  const phone = new Ledger(io, () => "phone000", () => clock.now);
  const here = new Ledger(io, () => "d1mac000", () => clock.now);
  const marks = { text: undefined as string | undefined };
  const since = new Since(
    { ledger: t.data.ledger, me: "d1mac000", deviceNames: async () => new Map([["phone000", "Phone"]]), entries: () => t.activity.list() },
    { read: async () => marks.text, write: async (s) => { marks.text = s; } },
  );
  t.env.since = since;
  const explained: (number | undefined)[] = [];
  t.env.explain = (src) => { explained.push(src.from); };
  const open = () => {
    const root = document.createElement("div");
    document.body.appendChild(root);
    const c = new AppController(root, APP, t.env);
    started.push(c);
    c.load();
    return { root, c };
  };
  const write = async (l: Ledger, task: string, more: Record<string, unknown> = {}) => {
    await l.write(DATA, [{ op: "add", l: "chores", row: `c-${task}`, v: { task, ...more } }]);
    for (const p of t.f.host.filesIn!(`${DATA.slice(0, -3)}/log`)) t.data.fileChanged(p);
  };
  return { ...t, clock, since, marks, explained, open, write, phone, here };
}

test("an app opened for the first time on a device sets its mark and says nothing; opened again, it says what came from elsewhere since, and those rows carry a dot", async () => {
  const t = chores();
  const first = t.open();
  await settle();
  assert.equal(text(first.root.querySelector(".gz-since")), "");
  assert.equal(await t.since.marks.get(APP), NOW, "the mark is the time the app opened");
  first.c.dispose();
  t.clock.now += HOUR;
  await t.write(t.phone, "bins");
  await t.write(t.phone, "dishes");
  await t.write(t.here, "laundry");
  const data = [{ dataPath: DATA, recorded: [] }];
  assert.equal(await t.since.count(APP, data), 2, "the sidebar's count: what came from elsewhere");
  t.clock.now += HOUR;
  const second = t.open();
  await settle();
  assert.equal(text(second.root.querySelector(".gz-since")), "Since 12:00: 2 from Phone");
  assert.deepEqual([...second.root.querySelectorAll("tbody tr.gz-arrived td:first-child")].map(text), ["bins", "dishes"]);
  assert.deepEqual([...second.root.querySelectorAll("tbody tr:not(.gz-arrived) td:first-child")].map(text), ["laundry"]);
  assert.equal(await t.since.marks.get(APP), NOW + 2 * HOUR, "the mark moved to the time it opened");
  assert.equal(await t.since.count(APP, data), 0);
  (second.root.querySelector(".gz-since button") as HTMLElement).dispatchEvent(new window.Event("click"));
  await settle();
  assert.deepEqual(t.explained, [NOW], "selecting the line opens the figure's Explain at the mark");
  second.c.dispose();
  const third = t.open();
  await settle();
  assert.equal(text(third.root.querySelector(".gz-since")), "", "nothing came since it was last looked at");
});

test("the line opens Explain only when a row that came counts in the figure; when the figure leaves them all out, as a file's rows still to check, the line is text", async () => {
  const t = chores({ ...CHORES, panels: [{ view: "number", title: "Sam's chores", source: "chores", agg: "count", where: { who: "Sam" } }, CHORES.panels[2]] });
  t.open().c.dispose();
  await settle();
  t.clock.now += HOUR;
  await t.write(t.phone, "bins", { who: "Alex" });
  t.clock.now += HOUR;
  const second = t.open();
  await settle();
  assert.equal(text(second.root.querySelector(".gz-since")), "Since 12:00: 1 from Phone");
  assert.ok(!second.root.querySelector(".gz-since button"), "Sam's count can't have moved");
  second.c.dispose();
  t.clock.now += HOUR;
  await t.write(t.phone, "dishes", { who: "Sam" });
  t.clock.now += HOUR;
  const third = t.open();
  await settle();
  assert.equal(text(third.root.querySelector(".gz-since button")), "Since 14:00: 1 from Phone");
});

test("a mark is kept per app in the device's own file, and follows a renamed app", async () => {
  const t = chores();
  t.since.marks.set(APP, NOW);
  t.since.marks.set("Apps/Other.md", NOW - HOUR);
  t.since.marks.move(APP, "Apps/Tasks.md");
  await settle();
  assert.deepEqual(JSON.parse(t.marks.text!), { "Apps/Other.md": NOW - HOUR, "Apps/Tasks.md": NOW });
  assert.equal(await t.since.marks.get(APP), undefined);
});

test("a log that changes while the sidebar's count is read is counted again at the next look", async () => {
  const events: LedgerEvent[] = [add("phone", MARK + HOUR, "chores", { task: "bins" })];
  let version = 0;
  const ledger = {
    version: () => version,
    // A sync lands while the logs are read: what was read misses it.
    eventsAfter: async () => {
      const read = [...events];
      events.push(add("phone", MARK + 2 * HOUR, "chores", { task: "dishes" }));
      version++;
      return read;
    },
  };
  const since = new Since({ ledger, me: "d1mac000", deviceNames: async () => new Map(), entries: async () => [] }, { read: async () => JSON.stringify({ [APP]: MARK }), write: async () => {} });
  const data = [{ dataPath: DATA, recorded: [] }];
  assert.equal(await since.count(APP, data), 1);
  ledger.eventsAfter = async () => [...events];
  assert.equal(await since.count(APP, data), 2, "the version read after the first count isn't the one it was worked out at");
});

test("an app closed before the marks file is read keeps the time it closed as its mark", async () => {
  let open: (text: string) => void = () => {};
  const read = new Promise<string>((r) => { open = r; });
  const marks = { text: undefined as string | undefined };
  const since = new Since({ ledger: undefined, me: "d1mac000", deviceNames: async () => new Map(), entries: async () => [] }, { read: () => read, write: async (s) => { marks.text = s; } });
  const clock = { now: NOW };
  const line = new SinceLine(since, APP, { now: () => new Date(clock.now), redrawRows: () => {}, explainer: async () => undefined });
  line.start([{ dataPath: DATA, recorded: [] }]);
  clock.now += HOUR;
  line.stop();
  open(JSON.stringify({ [APP]: MARK }));
  await settle();
  assert.equal(await since.marks.get(APP), NOW + HOUR);
  assert.deepEqual(JSON.parse(marks.text!), { [APP]: NOW + HOUR });
});

test("a rhythm's miss, which the device running background work keeps in the data note, isn't a row that came: neither the line nor the sidebar's count tells it", async () => {
  const { EXPECT_MISSED } = await import("../src/background-rhythms.ts");
  const t = chores();
  const first = t.open();
  await settle();
  first.c.dispose();
  t.clock.now += HOUR;
  await t.phone.write(DATA, [{ op: "add", l: EXPECT_MISSED, row: "miss-1", v: { rule: "weigh-in", window: "2026-11-18", at: "2026-11-18T13:00" } }]);
  await t.write(t.phone, "bins");
  const data = [{ dataPath: DATA, recorded: [] }];
  assert.equal(await t.since.count(APP, data), 1);
  t.clock.now += HOUR;
  const second = t.open();
  await settle();
  assert.equal(text(second.root.querySelector(".gz-since")), "Since 12:00: 1 from Phone");
  assert.deepEqual([...second.root.querySelectorAll("tbody tr.gz-arrived td:first-child")].map(text), ["bins"]);
});

test("the line names a device by the name its file in the plugin's folder says, though the heartbeat hasn't read it yet", async () => {
  await import("./support/plugin.ts");
  const { sinceEnv } = await import("../src/host.ts");
  const dir = ".obsidian/plugins/gizmo";
  const files: Record<string, string> = {
    [`${dir}/devices/5y6h3w32.json`]: JSON.stringify({ id: "5y6h3w32", name: "Łukasz’s iPhone", host: "obsidian", priority: 1, seen: NOW }),
  };
  const adapter = {
    exists: async (p: string) => Object.keys(files).some((f) => f === p || f.startsWith(`${p}/`)),
    list: async (p: string) => ({ files: Object.keys(files).filter((f) => f.startsWith(`${p}/`)), folders: [] }),
    read: async (p: string) => files[p],
  };
  const plugin = { app: { vault: { adapter } }, manifest: { dir }, beat: { beats: [] }, device: { id: "3q6o6a4g" }, dataLayer: {}, activity: { list: async () => [] } };
  const names = await sinceEnv(plugin as never).deviceNames();
  assert.equal(names.get("5y6h3w32"), "Łukasz’s iPhone");
});

test("a mark follows an app another device renamed, once this device pairs the delete and the create a sync brought", async () => {
  await import("./support/plugin.ts");
  const { default: GizmoPlugin } = await import("../src/main.ts");
  const plugin = new GizmoPlugin({} as never, { id: "gizmo", dir: ".obsidian/plugins/gizmo" } as never);
  const marks = { text: JSON.stringify({ "Apps/Practice.md": MARK }) as string | undefined };
  const since = new Since({ ledger: undefined, me: "5y6h3w32", deviceNames: async () => new Map(), entries: async () => [] }, { read: async () => marks.text, write: async (s) => { marks.text = s; } });
  const moved: string[] = [];
  Object.assign(plugin, { since, activity: { rename: async (from: string, to: string) => { moved.push(`${from} → ${to}`); } } });
  plugin.renamedElsewhere("Apps/Practice.md", "Apps/Practice log.md");
  await settle();
  assert.deepEqual(moved, ["Apps/Practice.md → Apps/Practice log.md"]);
  assert.equal(await since.marks.get("Apps/Practice log.md"), MARK);
  assert.equal(await since.marks.get("Apps/Practice.md"), undefined);
});
