import assert from "node:assert/strict";
import { test } from "node:test";
import {
  awayFor, awayRange, awayRanges, awayText, awayWindow, backText, currentAway, endAway, endedAway, endLabel, withAway, type Away,
} from "../src/away.ts";
import { EXPECT_MISSED } from "../src/background-rhythms.ts";
import { streak } from "../src/group.ts";
import { moveKeys } from "../src/identity.ts";
import { panelValue } from "../src/panel-value.ts";
import { checkPanel, type Panel } from "../src/spec.ts";
import { SettingsFile, type StoredData } from "../src/stored.ts";
import { fakeBackground } from "./support/fakes.ts";

const settle = async (n = 8) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 10)); };
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** A local time, as the fakes' clock counts it (it starts Wednesday 18 November 2026, 12:00). */
const at = (y: number, m: number, d: number, h = 0, min = 0) => new Date(y, m - 1, d, h, min).getTime();
const NOW = new Date(at(2026, 11, 18, 12));

const MEDS = {
  app: "Meds",
  panels: [{ view: "button", label: "Took it", save: "doses", shortcut: "took" }],
  expect: [{ id: "meds", every: "day", by: "10:00", source: "doses", say: "no dose by 10:00" }],
};
const MEDS_PATH = "Apps/Meds.md";
const MEDS_DATA = "Apps/Meds data.md";
/** Thursday and Friday away. */
const TRIP = { from: at(2026, 11, 19), to: at(2026, 11, 21) };

/** Meds, seen first at the fakes' start, with these away days. */
async function meds(ranges: Away[]) {
  const t = fakeBackground({ [MEDS_PATH]: { fm: MEDS } });
  t.away.ranges = ranges;
  await t.bg.start();
  await settle();
  const missed = async () => (await t.env.store!(MEDS_DATA, MEDS_PATH).rows(EXPECT_MISSED)).map((r) => r.window);
  const tick = async (ms: number) => {
    t.advance(ms);
    await t.bg.tick();
    await settle();
  };
  return { ...t, missed, tick };
}

test("a covered app's windows inside the away days ask nothing and count as neither met nor missed: no notice, no push, nothing kept; after them it asks as before", async () => {
  const t = await meds([{ ...TRIP, apps: [MEDS_PATH] }]);
  await t.tick(20 * HOUR);
  assert.deepEqual(t.bg.asks.list(), [], "Thursday 08:00: the window open now is away");
  await t.tick(2 * DAY + 4 * HOUR);
  assert.deepEqual(await t.missed(), ["2026-11-21"], "Saturday's miss is kept; Thursday's and Friday's are not");
  assert.deepEqual(t.notices.filter((n) => n.startsWith("Meds")), ["Meds: no dose by 10:00"]);
  assert.deepEqual(t.out.pushed.map((p) => p.window?.deadline), [at(2026, 11, 21, 10)]);
  assert.deepEqual(t.bg.asks.list().map((a) => a.text), ["no dose by 10:00 (Sat Nov 21)"]);
});

test("away days that don't cover an app leave it asking and missing as before", async () => {
  const t = await meds([{ ...TRIP, apps: ["Apps/Practice.md"] }]);
  await t.tick(20 * HOUR);
  assert.deepEqual(t.bg.asks.list().map((a) => a.text), ["Took it? by 10:00"]);
  await t.tick(2 * DAY + 4 * HOUR);
  assert.deepEqual(await t.missed(), ["2026-11-19", "2026-11-20", "2026-11-21"]);
});

test("away days set while a miss waits take its ask away, and asks come back when they end", async () => {
  const t = await meds([]);
  await t.tick(23 * HOUR);
  assert.deepEqual(t.bg.asks.list().map((a) => a.text), ["no dose by 10:00 (Thu Nov 19)"]);
  t.away.ranges = [{ ...TRIP, apps: [MEDS_PATH] }];
  t.bg.awayChanged();
  await settle();
  assert.deepEqual(t.bg.asks.list(), []);
  t.away.ranges = [];
  t.bg.awayChanged();
  await settle();
  assert.deepEqual(t.bg.asks.list().map((a) => a.text), ["no dose by 10:00 (Thu Nov 19)"]);
});

test("a window passed as away while the range ran is decided again once End now leaves it out: its miss is kept, told and asked", async () => {
  const t = await meds([{ from: at(2026, 11, 17), to: at(2026, 11, 21), apps: [MEDS_PATH] }]);
  await t.tick(23 * HOUR);
  assert.deepEqual(await t.missed(), [], "Thursday 11:00: Thursday's deadline passed while away");
  assert.deepEqual(t.bg.asks.list(), []);
  t.away.ranges = endAway(t.away.ranges, t.env.now());
  t.bg.awayChanged();
  await t.tick(60_000);
  assert.deepEqual(await t.missed(), ["2026-11-19"], "the range now ends with Wednesday, so Thursday's window is no longer away");
  assert.deepEqual(t.notices.filter((n) => n.startsWith("Meds")), ["Meds: no dose by 10:00"]);
  assert.deepEqual(t.bg.asks.list().map((a) => a.text), ["no dose by 10:00 (Thu Nov 19)"]);
  await t.tick(DAY);
  assert.deepEqual(await t.missed(), ["2026-11-19", "2026-11-20"], "and the days after go on as before");
  assert.equal(t.notices.filter((n) => n.startsWith("Meds")).length, 2, "Thursday's miss is told once");
});

test("a window passed as away under a range that is over stays away", async () => {
  const t = await meds([{ ...TRIP, apps: [MEDS_PATH] }]);
  await t.tick(3 * DAY);
  assert.deepEqual(await t.missed(), ["2026-11-21"]);
  await t.tick(DAY);
  assert.deepEqual(await t.missed(), ["2026-11-21", "2026-11-22"], "Thursday's and Friday's windows are not decided again");
});

test("a window counts as away when the time to meet it, from its start to its deadline, overlaps the range", () => {
  const w = { start: at(2026, 11, 18), deadline: at(2026, 11, 18, 10), end: at(2026, 11, 19) };
  assert.ok(awayWindow([{ from: at(2026, 11, 18, 8), to: at(2026, 11, 25) }], w), "the trip starts before the deadline");
  assert.ok(awayWindow([{ from: at(2026, 11, 10), to: at(2026, 11, 18, 1) }], w), "the trip ends after the window starts");
  assert.ok(!awayWindow([{ from: at(2026, 11, 18, 10), to: at(2026, 11, 25) }], w), "the trip starts at the deadline");
  assert.ok(!awayWindow([{ from: at(2026, 11, 10), to: at(2026, 11, 18) }], w), "the trip ends as the window starts");
  assert.ok(!awayWindow([], w));
});

test("a streak skips each period the away days overlap: a skipped period neither adds to the run nor breaks it", () => {
  const days = (...ds: number[]) => ds.map((d) => ({ at: at(2026, 11, d, 9) }));
  const now = new Date(at(2026, 11, 19, 12));
  const trip = [{ from: at(2026, 11, 17), to: at(2026, 11, 19) }];
  assert.equal(streak(days(14, 15, 16, 19), "at", "day", now), 1);
  assert.equal(streak(days(14, 15, 16, 19), "at", "day", now, trip), 4);
  assert.equal(streak(days(14, 15, 16, 17, 19), "at", "day", now, trip), 4, "a row on a day away doesn't add");
  assert.equal(streak(days(14, 15, 16), "at", "day", new Date(at(2026, 11, 18, 12)), trip), 3, "today away and nothing yet: the run before stands");
  assert.equal(streak(days(14, 16, 19), "at", "day", now, trip), 2, "a day missed before the trip still breaks it");
  const p = checkPanel({ view: "number", source: "doses", group: "at", per: "day", agg: "streak" }, true).panel as Panel;
  assert.equal(panelValue(p, days(14, 15, 16, 19), now, trip).value, 4);
  assert.equal(panelValue(p, days(14, 15, 16, 19), now).value, 1);
});

test("what a range left out is counted when it ends, and the notice says how many asks in which apps", async () => {
  const t = await meds([{ ...TRIP, apps: [MEDS_PATH] }]);
  await t.tick(DAY + 20 * HOUR);
  assert.ok((await t.bg.capture("took @2026-11-20 07:30")).ok, "Friday's dose, logged while away");
  await t.tick(DAY + 4 * HOUR);
  const left = await t.bg.leftOut({ ...TRIP, apps: [MEDS_PATH, "Apps/Gone.md"] });
  assert.deepEqual(left, [{ app: "Meds", n: 1 }], "Thursday's window, which nothing met");
  assert.equal(backText(left!), "You're back: 1 ask in 1 app was left out while you were away: Meds (1).");
  assert.equal(
    backText([{ app: "Medication log", n: 2 }, { app: "Practice", n: 3 }, { app: "Weight", n: 4 }]),
    "You're back: 9 asks in 3 apps were left out while you were away: Medication log (2), Practice (3), Weight (4).",
  );
  assert.equal(backText([]), "You're back: nothing was left out while you were away.");
});

test("what a range left out counts only windows that would have asked: none whose deadline came before the rhythm was first checked", async () => {
  // Meds is first checked on Wednesday at 12:00, after that day's 10:00 deadline.
  const t = await meds([{ from: at(2026, 11, 16), to: at(2026, 11, 22), apps: [MEDS_PATH] }]);
  await t.tick(DAY + DAY - 1 * HOUR);
  t.away.ranges = endAway(t.away.ranges, t.env.now());
  assert.deepEqual(t.away.ranges.map((r) => [r.from, r.to]), [[at(2026, 11, 16), at(2026, 11, 20)]]);
  assert.deepEqual(await t.bg.leftOut(t.away.ranges[0]), [{ app: "Meds", n: 1 }], "Thursday's window; Monday's to Wednesday's were never to be asked");
});

test("the Away window's range: from the first day's start to the day after the last; one now or ahead at a time; End now ends it with yesterday", () => {
  const apps = [MEDS_PATH];
  const r = awayRange("2026-12-20", "2027-01-03", apps, NOW);
  assert.deepEqual(r, { from: at(2026, 12, 20), to: at(2027, 1, 4), apps });
  assert.deepEqual(awayRange("2026-12-20", "2026-12-19", apps, NOW), { error: "The last day can't come before the first." });
  assert.deepEqual(awayRange("2026-11-10", "2026-11-17", apps, NOW), { error: "The last day is already over." });
  assert.deepEqual(awayRange("2026-11-18", "2026-11-18", [], NOW), { error: "Tick at least one app." });
  assert.deepEqual(awayRange("", "2026-11-18", apps, NOW), { error: "Pick the first and the last day away." });
  const away = r as Away;
  assert.equal(awayText(away, NOW), "Away from Dec 20 until Jan 3");
  assert.equal(endLabel(away, NOW), "Cancel");
  const during = new Date(at(2026, 12, 28, 15));
  assert.equal(awayText(away, during), "Away until Jan 3");
  assert.equal(endLabel(away, during), "End now");

  const past = { from: at(2026, 10, 1), to: at(2026, 10, 8), apps, told: true as const };
  const ranges = withAway([past, away], { from: at(2026, 11, 18), to: at(2026, 11, 21), apps }, NOW.getTime());
  assert.deepEqual(ranges.map((x) => x.from), [past.from, at(2026, 11, 18)], "past ranges stay, for streaks; the one ahead gives way");
  assert.equal(currentAway(ranges, NOW.getTime())?.from, at(2026, 11, 18));
  assert.deepEqual(endAway(ranges, NOW), [past], "one that started today goes whole");
  const ended = endAway([past, { ...away, from: at(2026, 12, 20) }], during);
  assert.deepEqual(ended.map((x) => [x.from, x.to]), [[past.from, past.to], [at(2026, 12, 20), at(2026, 12, 28)]]);
  assert.equal(endedAway(ended, during.getTime())?.from, at(2026, 12, 20), "ended and not yet told");
  assert.equal(currentAway(ended, during.getTime()), undefined);
  assert.deepEqual(endAway([away], NOW), [], "one still ahead is taken away");
});

test("away days live in data.json: they survive a save and a reload on another device, junk is left out, and a renamed app stays covered", async () => {
  let disk = JSON.stringify({ grants: {} });
  const io = { load: async () => JSON.parse(disk) as unknown, save: async (d: StoredData) => { disk = JSON.stringify(d); } };
  const laptop = new SettingsFile(io);
  const phone = new SettingsFile(io);
  await laptop.open();
  await phone.open();
  const range: Away = { ...TRIP, apps: [MEDS_PATH] };
  laptop.data.away = [range];
  await laptop.save();
  phone.data.grants[MEDS_PATH] = [];
  await phone.reload();
  await phone.save();
  assert.deepEqual(JSON.parse(disk).away, [range]);
  assert.deepEqual(awayRanges(phone.data.away), [range]);
  assert.deepEqual(awayRanges([range, { from: "x", to: 1, apps: [] }, { from: 1, to: 2, apps: [3] }, null]), [range]);
  assert.deepEqual(awayRanges(undefined), []);
  const stored: StoredData = { grants: {}, away: [{ ...range, apps: [MEDS_PATH, "Apps/Practice.md"] }] };
  assert.ok(moveKeys(stored, MEDS_PATH, "Apps/Pills.md"));
  assert.deepEqual(awayFor(stored.away!, "Apps/Pills.md"), [TRIP]);
  assert.deepEqual(awayFor(stored.away!, MEDS_PATH), []);
});

test("telling that away days ended keeps the away days set, or synced in, while it counted what they left out", async () => {
  // The command's module takes Notice from "obsidian": the plugin's test support gives it the stub.
  await import("./support/plugin.ts");
  const { endAwayNow } = await import("../src/away-command.ts");
  const ended: Away = { from: Date.now() - 5 * DAY, to: Date.now() - DAY, apps: [MEDS_PATH] };
  const next: Away = { from: Date.now() + DAY, to: Date.now() + 3 * DAY, apps: [MEDS_PATH] };
  const plugin = {
    store: { away: [ended] as Away[] },
    saveSettings: async () => {},
    grantsChanged: () => {},
    background: {
      awayChanged: () => {},
      leftOut: async () => {
        plugin.store.away = [...plugin.store.away, next];
        return [{ app: "Meds", n: 1 }];
      },
    },
  };
  await endAwayNow(plugin as never);
  assert.deepEqual(plugin.store.away, [{ ...ended, told: true }, next]);
});
