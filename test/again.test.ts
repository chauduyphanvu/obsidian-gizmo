import assert from "node:assert/strict";
import { test } from "node:test";
import { undoEntry } from "../src/activity.ts";
import { captureTargets, parseLine, plannedText } from "../src/capture.ts";
import { lineOf } from "../src/kind.ts";
import { rowId } from "../src/ledger.ts";
import { rowIdOf } from "../src/ledger-store.ts";
import { identityText, newIdentity, type Opened, type Payload } from "../src/share-crypto.ts";
import { ingest } from "../src/share-ingest.ts";
import { readSpec } from "../src/spec.ts";
import { stampOf } from "../src/time.ts";
import { fakeBackground } from "./support/fakes.ts";
import { RELAY, memoryRelay } from "./support/relay.ts";

// The spike of "repeat after done": `again 3 months` after a time still to come plans one row that,
// once a row settles it, plans the next one that long after: a row logged here, or a writer accepted in Next.

const KIND = "Kinds/Chore.md";
const CHORE = { kind: "chore", shortcut: "chore", fields: { task: "text", who: ["Alex", "Sam"], area: ["upkeep", "kitchen"] }, match: { task: "exact", at: "2d" } };
const settle = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 10)); };

test("again <n> <period> after a time still to come plans one row that keeps how long after each time it's done the next one is", async () => {
  const now = new Date(2026, 10, 18, 12, 0);
  const spec = readSpec(CHORE, { now, path: KIND })!.spec!;
  const index = captureTargets([{ path: KIND, name: "Chore", shortcuts: new Map(spec.panels.filter((ps) => ps.panel.alias).map((ps) => [ps.panel.alias!, ps])) }]);
  const p = parseLine('chore "Replace the furnace filter" Sam upkeep @dec 12 again 3 months', index, now);
  assert.ok(p.ok, JSON.stringify(p));
  const dec12 = new Date(2026, 11, 12, 12, 0);
  assert.deepEqual([p.at?.getTime(), p.again, p.params?.at], [dec12.getTime(), "3 months", `${stampOf(dec12)} again 3 months`]);
  assert.equal(plannedText({ at: p.at!, again: p.again }, now), "planned Sat Dec 12, then 3 months after each time it's done");
  const year = parseLine("chore Filter Sam upkeep @dec 12 again 1 years", index, now);
  assert.equal(year.ok && year.again, "1 year");
  const wrong = (line: string) => { const r = parseLine(line, index, now); return r.ok ? "ran" : r.error; };
  assert.equal(wrong("chore Filter Sam upkeep @dec 12 again 3 fortnights"), "again takes a count and a period: again 3 months, again 1 year, again 2 weeks");
  assert.equal(wrong("chore Filter Sam upkeep @yday again 3 months"), "again plans the next time from a time still to come, e.g. @dec 12 again 3 months");
  assert.equal(wrong("chore Filter Sam upkeep @every month until 2027-06-01 again 3 months"), "again follows one time, not every, e.g. @dec 12 again 3 months");

  const t = fakeBackground({ [KIND]: { fm: CHORE } });
  await t.bg.start();
  assert.ok((await t.bg.capture('chore "Replace the furnace filter" Sam upkeep @dec 12 again 3 months')).ok);
  const rows = await t.env.store!("Kinds/Chore data.md", KIND).rows("chore");
  assert.deepEqual(rows.map((r) => ({ ...r })), [{ task: "Replace the furnace filter", who: "Sam", area: "upkeep", at: stampOf(dec12), line: "planned", again: "3 months" }]);
});

test("accepting a writer whose row settles a planned row with again plans the next one that long after, in the same change, under an id from the row it follows", async () => {
  const fm = { ...CHORE, share: { relay: RELAY, key: { secret: "chore-key" } } };
  const t = fakeBackground({ [KIND]: { fm } });
  t.f.secrets["chore-key"] = identityText(await newIdentity("Me"));
  const relay = memoryRelay({ now: () => t.env.now().getTime() });
  const plain = t.f.host.fetch;
  t.f.host.fetch = (url, headers, init) => (url.startsWith(RELAY) ? relay.fetch(url, headers, init) : plain(url, headers, init));
  await t.bg.start();
  assert.ok((await t.bg.capture("chore Filter Sam upkeep @2026-11-19 08:00 again 3 months")).ok);
  t.advance(22 * 3_600_000); // Thu 19th 10:00
  const store = t.env.store!("Kinds/Chore data.md", KIND);
  const bo = "bbbbbbbbbbbbbbbb";
  const msg = (payload: Payload): Opened => ({ kid: "m", writer: bo, name: "Bo", payload });
  await ingest(store, { name: "chore", fields: CHORE.fields }, [msg({ t: "add", id: "00000000000000d2", r: { task: "Filter", who: "Sam", area: "upkeep", at: "2026-11-19T09:58" } })], { self: "eeeeeeeeeeeeeeee", writers: () => undefined, now: t.env.now() });
  await t.bg.tick();
  await settle();
  const accept = t.bg.asks.list().find((a) => a.text.startsWith("Accept rows from Bo"));
  assert.ok(accept, t.bg.asks.list().map((a) => a.text).join(" | "));
  const r = await t.bg.settleAsk(accept, "answer");
  assert.ok(r.ok, JSON.stringify(r));
  const after = await store.rows("chore");
  const plan = after.find((x) => x.at === stampOf(new Date(2026, 10, 19, 8, 0)))!;
  const bos = after.find((x) => x.writer === bo)!;
  const next = after.find((x) => x !== plan && lineOf(x) === "planned")!;
  assert.equal(plan.matched, rowIdOf(bos));
  assert.ok(next, JSON.stringify(after));
  assert.deepEqual({ ...next }, { task: "Filter", who: "Sam", area: "upkeep", at: stampOf(new Date(2027, 1, 19, 9, 58)), line: "planned", again: "3 months" });
  assert.equal(rowIdOf(next), rowId(`again\n${rowIdOf(plan)}`), "two devices settling the same row plan one next row");
  // One change: Undo takes back the accept, the settle and the next row.
  const [entry] = await t.activity.list(KIND);
  assert.equal(entry.id, r.entryId);
  await undoEntry(entry, t.undoIO);
  assert.deepEqual((await store.rows("chore")).filter((x) => lineOf(x) === "planned").map((x) => [x.at, x.matched]), [[stampOf(new Date(2026, 10, 19, 8, 0)), undefined]]);
});

test("It happened in Next on a planned row with again plans the next one that long after, in the same change; Dismiss plans none", async () => {
  const t = fakeBackground({ [KIND]: { fm: CHORE } });
  await t.bg.start();
  assert.ok((await t.bg.capture("chore Filter Sam upkeep @2026-11-19 08:00 again 3 months")).ok);
  assert.ok((await t.bg.capture("chore Oven Alex kitchen @2026-11-19 09:00 again 2 weeks")).ok);
  t.advance(26 * 3_600_000); // Thu 19th 14:00: both passed with nothing settling them
  await t.bg.tick();
  await settle();
  const ask = (task: string) => t.bg.asks.list().find((a) => a.text.startsWith(task))!;
  assert.ok(ask("Filter"), t.bg.asks.list().map((a) => a.text).join(" | "));
  const r = await t.bg.settleAsk(ask("Filter"), "answer");
  assert.ok(r.ok, JSON.stringify(r));
  assert.ok((await t.bg.settleAsk(ask("Oven"), "dismiss")).ok);
  const store = t.env.store!("Kinds/Chore data.md", KIND);
  const rows = await store.rows("chore");
  const plan = rows.find((x) => x.task === "Filter" && x.at === stampOf(new Date(2026, 10, 19, 8, 0)))!;
  const next = rows.find((x) => x !== plan && lineOf(x) === "planned")!;
  assert.equal(lineOf(plan), "logged", "it happened, so it counts as logged");
  assert.ok(next, JSON.stringify(rows));
  assert.deepEqual({ ...next }, { task: "Filter", who: "Sam", area: "upkeep", at: stampOf(new Date(2027, 1, 19, 8, 0)), line: "planned", again: "3 months" });
  assert.equal(rowIdOf(next), rowId(`again\n${rowIdOf(plan)}`));
  assert.equal(rows.filter((x) => x.task === "Oven").length, 1, "a planned row set aside plans no next one");
  const [entry] = await t.activity.list(KIND).then((l) => l.filter((e) => e.id === r.entryId));
  await undoEntry(entry, t.undoIO);
  assert.deepEqual((await store.rows("chore")).filter((x) => x.task === "Filter").map((x) => lineOf(x)), ["planned"]);
});

test("a row logged here that settles a planned row with again plans the next one that long after, in the same change, under an id from the row it follows", async () => {
  const t = fakeBackground({ [KIND]: { fm: CHORE } });
  await t.bg.start();
  assert.ok((await t.bg.capture("chore Filter Sam upkeep @2026-11-19 08:00 again 3 months")).ok);
  t.advance(22 * 3_600_000); // Thu 19th 10:00
  assert.ok((await t.bg.capture("chore Filter Sam upkeep")).ok);
  await settle();
  const store = t.env.store!("Kinds/Chore data.md", KIND);
  const after = await store.rows("chore");
  const plan = after.find((x) => x.at === stampOf(new Date(2026, 10, 19, 8, 0)))!;
  const done = after.find((x) => lineOf(x) === "logged")!;
  const next = after.find((x) => x !== plan && lineOf(x) === "planned");
  assert.equal(plan.matched, rowIdOf(done));
  assert.ok(next, JSON.stringify(after));
  assert.deepEqual({ ...next }, { task: "Filter", who: "Sam", area: "upkeep", at: stampOf(new Date(2027, 1, 19, 10, 0)), line: "planned", again: "3 months" });
  assert.equal(rowIdOf(next), rowId(`again\n${rowIdOf(plan)}`));
  // One change: Undo takes back the row logged, the settle and the next row.
  const [entry] = await t.activity.list(KIND);
  await undoEntry(entry, t.undoIO);
  assert.deepEqual((await store.rows("chore")).map((x) => [x.at, x.line, x.matched]), [[stampOf(new Date(2026, 10, 19, 8, 0)), "planned", undefined]]);
});
