import { document } from "./support/dom.ts";
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { AppController } from "../src/app.ts";
import { fileRowIds, importRows, importedText, readImports, runImport } from "../src/import.ts";
import { undoEntry } from "../src/activity.ts";
import { permissionsOf } from "../src/permissions.ts";
import { readSpec } from "../src/spec.ts";
import { rowIdOf } from "../src/ledger-store.ts";
import { matchRows, readMatch } from "../src/match.ts";
import { fakeBackground, fakeEnv } from "./support/fakes.ts";

const KIND = "Kinds/Spend.md";
const KIND_DATA = "Kinds/Spend data.md";
const FIELDS = { amount: "number", category: ["food", "home", "travel"], memo: "text" } as Record<string, string | string[]>;
const SPEND = {
  kind: "spend", fields: FIELDS,
  import: { bank: { folder: "Inbox/Bank", amount: "-Amount", at: "Posted Date", memo: "Description" } },
  match: { amount: "exact", at: "2d" },
};
const CSV = [
  "Posted Date,Description,Amount",
  "11/17/2026,CORNER CAFE,-14.50",
  "11/17/2026,CORNER CAFE,-14.50",
  "11/18/2026,CITY POWER,-82.10",
  "11/18/2026,PAYROLL,2400.00",
  "",
].join("\n");

const settle = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 10)); };
const started: AppController[] = [];
afterEach(() => { for (const c of started.splice(0)) c.dispose(); });

test("import is a set of named maps: field to column, at among them, and a folder to read", () => {
  const r = readImports(SPEND.import, FIELDS);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.maps, [{
    name: "bank", folder: "Inbox/Bank",
    columns: { amount: { column: "Amount", negate: true }, at: { column: "Posted Date", negate: false }, memo: { column: "Description", negate: false } },
  }]);
  assert.deepEqual(readImports({ bank: { amount: "Amount" }, card: { at: "Date", memo: "-Text", nope: "X" } }, FIELDS).errors, [
    "import.bank needs at: the column that says when each row happened",
    "import.card: a - before a column turns a number's sign, and memo isn't a number",
    "import.card: \"nope\" isn't a field of the kind; its fields are at, amount, category, memo",
  ]);
});

test("a file's rows become attested rows, a number's sign turned, a US date read as a date, each with an id from what it holds", () => {
  const [map] = readImports(SPEND.import, FIELDS).maps;
  const records = [
    { "Posted Date": "11/17/2026", Description: "CORNER CAFE", Amount: -14.5 },
    { "Posted Date": "11/17/2026", Description: "CORNER CAFE", Amount: -14.5 },
    { "Posted Date": "13/40/2026", Description: "BAD", Amount: -1 },
    { Description: "NO DATE", Amount: -1 },
  ];
  const one = importRows("spend", map, FIELDS, records);
  assert.deepEqual(one.rows.map((r) => r.row), [
    { amount: 14.5, at: "2026-11-17", memo: "CORNER CAFE", line: "attested" },
    { amount: 14.5, at: "2026-11-17", memo: "CORNER CAFE", line: "attested" },
  ]);
  assert.notEqual(one.rows[0].id, one.rows[1].id, "two of the same row are two rows");
  assert.deepEqual(one.skipped, ["row 3: Posted Date isn't a date", "row 4 has no Posted Date"]);
  assert.deepEqual(importRows("spend", map, FIELDS, records).rows.map((r) => r.id), one.rows.map((r) => r.id), "read again, the same ids");
});

test("an import map's value that starts with = is a formula over the file's columns, as in row: a fixed value is a quoted text or a number", () => {
  const fields = { what: ["systolic", "diastolic", "pulse"], value: "number", note: "text" } as Record<string, string | string[]>;
  const r = readImports({ cuff: { at: "Date", what: '="systolic"', value: "SYS", note: '=lower(field("Cuff Note"))' } }, fields);
  assert.deepEqual(r.errors, []);
  const records = [{ Date: "2026-11-17", SYS: "128", "Cuff Note": "After COFFEE" }, { Date: "2026-11-18", SYS: "121", "Cuff Note": "" }];
  assert.deepEqual(importRows("measurement", r.maps[0], fields, records).rows.map((x) => x.row), [
    { at: "2026-11-17", what: "systolic", value: 128, note: "after coffee", line: "attested" },
    { at: "2026-11-18", what: "systolic", value: 121, line: "attested" },
  ]);
  assert.deepEqual(readImports({ a: { at: "Date", value: "=7" } }, fields).maps[0].columns.value, { column: "=7", negate: false, formula: "7" });
  // A column's name is never a formula, so "Systolic" alone is still the column of that name.
  assert.deepEqual(readImports({ a: { at: "Date", value: "Systolic" } }, fields).maps[0].columns.value, { column: "Systolic", negate: false });
  assert.deepEqual(readImports({ a: { at: "Date", what: "=$kind", value: "=round(" } }, fields).errors, [
    "import.a: what: an import's formula reads the file's columns, not $kind",
    "import.a: value: the formula ends where a value should be",
  ]);
});

const MEASURE = { what: ["weight", "systolic", "diastolic", "pulse"], value: "number", note: "text", device: "text" } as Record<string, string | string[]>;
const CUFF = {
  folder: "Inbox/Cuff", at: "Date", device: "Model",
  rows: [{ what: '="systolic"', value: "Systolic" }, { what: '="diastolic"', value: "Diastolic" }, { what: '="pulse"', value: "Pulse" }],
};

test("an import way's rows make one row per entry from each record, sharing the way's at and its other columns; an entry with no number makes none", () => {
  const r = readImports({ cuff: CUFF }, MEASURE);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.maps[0].rows, [
    { what: { column: '="systolic"', negate: false, formula: '"systolic"' }, value: { column: "Systolic", negate: false } },
    { what: { column: '="diastolic"', negate: false, formula: '"diastolic"' }, value: { column: "Diastolic", negate: false } },
    { what: { column: '="pulse"', negate: false, formula: '"pulse"' }, value: { column: "Pulse", negate: false } },
  ]);
  const records = [
    { Date: "2026-11-17T07:38", Systolic: "128", Diastolic: "83", Pulse: "64", Model: "M3" },
    { Date: "2026-11-17T19:02", Systolic: "121", Diastolic: "79", Pulse: "", Model: "M3" },
  ];
  const one = importRows("measurement", r.maps[0], MEASURE, records);
  assert.deepEqual(one.rows.map((x) => x.row), [
    { at: "2026-11-17T07:38", device: "M3", what: "systolic", value: 128, line: "attested" },
    { at: "2026-11-17T07:38", device: "M3", what: "diastolic", value: 83, line: "attested" },
    { at: "2026-11-17T07:38", device: "M3", what: "pulse", value: 64, line: "attested" },
    { at: "2026-11-17T19:02", device: "M3", what: "systolic", value: 121, line: "attested" },
    { at: "2026-11-17T19:02", device: "M3", what: "diastolic", value: 79, line: "attested" },
  ]);
  assert.deepEqual(one.skipped, [], "a reading the cuff didn't take isn't a row that couldn't be read");
  assert.equal(new Set(one.rows.map((x) => x.id)).size, 5);
  assert.deepEqual(importRows("measurement", r.maps[0], MEASURE, records).rows.map((x) => x.id), one.rows.map((x) => x.id), "read again, the same ids");
  // An entry's column replaces the way's for that field; a - turns its sign.
  const own = readImports({ a: { at: "Date", note: "Note", rows: [{ value: "-Systolic", note: '="from the cuff"' }] } }, MEASURE);
  assert.deepEqual(importRows("measurement", own.maps[0], MEASURE, [{ Date: "2026-11-17", Systolic: "128", Note: "x" }]).rows.map((x) => x.row), [
    { at: "2026-11-17", note: "from the cuff", value: -128, line: "attested" },
  ]);
});

test("an import way's rows: ids from the way, the record's own id or what it holds, and the entry; counts are of rows; where and a record that can't be read count each entry", () => {
  const [map] = readImports({ cuff: { ...CUFF, id: "Reading", where: { Systolic: "> 0" } } }, MEASURE).maps;
  const records = [
    { Reading: "r1", Date: "2026-11-17T07:38", Systolic: "128", Diastolic: "83", Pulse: "64" },
    { Reading: "r2", Date: "2026-11-17T08:00", Systolic: "0", Diastolic: "0", Pulse: "0" },
    { Reading: "r3", Systolic: "120", Diastolic: "80", Pulse: "70" },
    { Reading: "r4", Date: "2026-11-18T07:30", Systolic: "131", Diastolic: "high", Pulse: "66" },
  ];
  const got = importRows("measurement", map, MEASURE, records);
  assert.deepEqual(got.rows.map((x) => [x.row.what, x.row.value]), [["systolic", 128], ["diastolic", 83], ["pulse", 64], ["systolic", 131], ["pulse", 66]]);
  assert.equal(got.left, 3, "the failed reading's three rows");
  assert.deepEqual(got.skipped, ["row 3 has no Date", "row 3 has no Date", "row 3 has no Date", "row 4: Diastolic isn't a number"]);
  // A reading the cuff revised keeps its ids: they come from its own id and the entry.
  const revised = importRows("measurement", map, MEASURE, [{ ...records[0], Pulse: "65" }]);
  assert.deepEqual(revised.rows.map((x) => x.id), got.rows.slice(0, 3).map((x) => x.id));
  // A way without rows gives the ids it gave before, by what a row holds or by the file's own id.
  const plain = readImports({ cuff: { at: "Date", what: '="systolic"', value: "Systolic" } }, MEASURE).maps[0];
  assert.deepEqual(importRows("measurement", plain, MEASURE, [records[0]]).rows.map((x) => x.id), ["5b4fe6d3648fcef9"]);
  assert.deepEqual(importRows("measurement", { ...plain, id: "Reading" }, MEASURE, [records[0]]).rows.map((x) => [x.id, x.was]), [["1a4e1c9a9e3e242c", "5b4fe6d3648fcef9"]]);
  const [systolic] = importRows("measurement", { ...map, id: undefined, where: undefined }, MEASURE, [records[0]]).rows;
  assert.notEqual(systolic.id, "5b4fe6d3648fcef9", "an entry's row is its own, apart from a way's single row");
});

test("an import way's rows are checked like its own columns", () => {
  const shape = "rows must be a list of sets of field: column, e.g. rows: [{what: '=\"systolic\"', value: Systolic}]";
  assert.deepEqual(readImports({
    a: { at: "Date", rows: [{ what: '="systolic"', valeu: "Systolic" }, { value: "-Note", note: "-Note" }, { at: "Time", folder: "Inbox" }] },
    b: { at: "Date", rows: [] },
    c: { at: "Date", rows: { value: "Systolic" } },
    d: { at: "Date", rows: ["Systolic"] },
    e: { at: "Date", rows: [{ value: "=round(" }] },
  }, MEASURE).errors, [
    "import.a.rows 1: \"valeu\" isn't a field of the kind; its fields are at, what, value, note, device",
    "import.a.rows 2: a - before a column turns a number's sign, and note isn't a number",
    "import.a.rows 3: at belongs on the way; its rows share it",
    "import.a.rows 3: folder belongs on the way; its rows share it",
    `import.b: ${shape}`,
    `import.c: ${shape}`,
    `import.d: ${shape}`,
    "import.e.rows 1: value: the formula ends where a value should be",
  ]);
});

test("a file read with an import way's rows is one activity entry and one Undo, its notice counts rows, and the card pairs each row on its own", async () => {
  const kind = { kind: "measurement", fields: MEASURE, import: { cuff: { at: "Date", rows: CUFF.rows } }, match: { what: "exact", value: 0.1, at: "0d" } };
  const path = "Kinds/Measurement.md";
  const t = fakeEnv({ [path]: { fm: kind } });
  const spec = readSpec(kind, { notes: t.env.notes, path })!.spec!;
  const store = t.env.store!("Kinds/Measurement data.md", path);
  await t.data.ledger!.write("Kinds/Measurement data.md", [{ op: "add", l: "measurement", row: "m1", v: { what: "diastolic", value: 83, at: "2026-11-17T07:40" } }]);
  const log = (what: string, changes: Parameters<NonNullable<typeof t.env.log>>[0]["changes"]) => t.activity.add({ app: path, actor: "you", what, changes }).then((e) => e?.id);
  const file = { path: "Inbox/Cuff/nov.csv", text: "Date,Systolic,Diastolic,Pulse\n2026-11-17T07:38,128,83,64\n2026-11-18T07:30,131,85,\n" };
  const done = await runImport({ store, now: () => t.env.now(), log }, spec.kind!, spec.kind!.imports[0], file);
  assert.equal(importedText(done, "Measurement", "nov.csv"), "Imported 5 rows from nov.csv into Measurement");
  const entries = await t.activity.list(path);
  assert.deepEqual(entries.map((e) => [e.what, e.changes.length]), [["Imported 5 rows from nov.csv", 5]]);
  const rows = await store.rows("measurement");
  const m = matchRows(rows.filter((x) => x.line === "attested"), rows.filter((x) => x.line !== "attested"), readMatch(kind.match, MEASURE).rule);
  assert.deepEqual(m.pairs.map((p) => [p.attested.what, p.logged.what]), [["diastolic", "diastolic"]]);
  assert.deepEqual(m.attestedOnly.map((x) => x.what), ["systolic", "pulse", "systolic", "diastolic"]);
  assert.deepEqual(await undoEntry(entries[0], t.undoIO), { undone: 5, total: 5 });
  assert.deepEqual((await store.rows("measurement")).map((x) => x.what), ["diastolic"]);
});

test("a kind with an import folder asks to read it; one without asks for nothing", () => {
  const t = fakeEnv({ [KIND]: { fm: SPEND } });
  const spec = readSpec(SPEND, { notes: t.env.notes, path: KIND })!.spec!;
  assert.deepEqual(permissionsOf(spec, KIND), ["read:Inbox/Bank"]);
  const plain = readSpec({ ...SPEND, import: { bank: { at: "Date" } } }, { notes: t.env.notes, path: KIND })!.spec!;
  assert.deepEqual(permissionsOf(plain, KIND), []);
});

test("an import adds every new row in one write and one activity entry, which one Undo takes back; read again it adds nothing", async () => {
  const t = fakeEnv({ [KIND]: { fm: SPEND } });
  const spec = readSpec(SPEND, { notes: t.env.notes, path: KIND })!.spec!;
  const store = t.env.store!(KIND_DATA, KIND);
  const log = (what: string, changes: Parameters<NonNullable<typeof t.env.log>>[0]["changes"]) => t.activity.add({ app: KIND, actor: "you", what, changes }).then((e) => e?.id);
  const file = { path: "Inbox/Bank/nov.csv", text: CSV };
  const deps = { store, now: () => t.env.now(), log };
  const first = await runImport(deps, spec.kind!, spec.kind!.imports[0], file);
  assert.deepEqual([first.added, first.there, first.gone], [4, 0, 0]);
  const rows = await store.rows("spend");
  assert.deepEqual(rows.map((r) => [r.amount, r.line]), [[14.5, "attested"], [14.5, "attested"], [82.1, "attested"], [-2400, "attested"]]);
  const entries = await t.activity.list(KIND);
  assert.deepEqual(entries.map((e) => [e.what, e.changes.length]), [["Imported 4 rows from nov.csv", 4]]);
  const again = await runImport(deps, spec.kind!, spec.kind!.imports[0], file);
  assert.deepEqual([again.added, again.there], [0, 4]);
  assert.equal((await t.activity.list(KIND)).length, 1, "nothing new, nothing kept");
  assert.deepEqual(await undoEntry(entries[0], t.undoIO), { undone: 4, total: 4 });
  assert.equal((await store.rows("spend")).length, 0);
  const after = await runImport(deps, spec.kind!, spec.kind!.imports[0], file);
  assert.deepEqual([after.added, after.gone], [0, 4], "rows imported, then undone, are told and stay out");
  assert.equal(importedText(after, "Spend", "nov.csv"), "Nothing new in nov.csv for Spend; 4 rows already imported, then deleted or undone, so left out");
});

test("an import changes no panel's total until its rows are accepted", async () => {
  const app = { app: "b", view: "number", title: "Total", source: "[[Spend]]", field: "amount", agg: "sum" };
  const t = fakeEnv({ [KIND]: { fm: SPEND }, "Apps/B.md": { fm: app } });
  await t.data.ledger!.write(KIND_DATA, [{ op: "add", l: "spend", row: "m1", v: { amount: 20, at: "2026-11-17T12:00" } }]);
  const root = document.createElement("div");
  document.body.appendChild(root);
  const c = new AppController(root, "Apps/B.md", t.env);
  started.push(c);
  c.load();
  await settle();
  assert.match(root.textContent ?? "", /Total20/);
  const spec = readSpec(SPEND, { notes: t.env.notes, path: KIND })!.spec!;
  await runImport({ store: t.env.store!(KIND_DATA, KIND), now: () => t.env.now() }, spec.kind!, spec.kind!.imports[0], { path: "Inbox/Bank/nov.csv", text: CSV });
  await settle();
  assert.match(root.textContent ?? "", /Total20/);
});

test("a new file in a kind's import folder is read in by the device running background work", async () => {
  const t = fakeBackground({ [KIND]: { fm: SPEND } });
  await t.bg.start();
  t.f.others.set("Inbox/Bank/nov.csv", CSV);
  t.changed("Inbox/Bank/nov.csv");
  await settle();
  const rows = await t.env.store!(KIND_DATA, KIND).rows("spend");
  assert.equal(rows.length, 4);
  assert.ok(t.notices.includes("Imported 4 rows from nov.csv into Spend"), t.notices.join("\n"));
  const [entry] = await t.activity.list(KIND);
  assert.equal(entry.actor, "import");
  t.f.others.set("Inbox/Bank/notes.txt", "not rows");
  t.changed("Inbox/Bank/notes.txt");
  await settle();
  assert.equal((await t.activity.list(KIND)).length, 1, "the same file read again, and a file of another kind, add nothing");
  assert.deepEqual(rows.map(rowIdOf), (await t.env.store!(KIND_DATA, KIND).rows("spend")).map(rowIdOf));
});

test("a device that doesn't run background work leaves the folder alone; the files there at start are read once it does", async () => {
  const t = fakeBackground({ [KIND]: { fm: SPEND } });
  t.f.others.set("Inbox/Bank/nov.csv", CSV);
  t.device.background = false;
  await t.bg.start();
  await settle();
  assert.equal((await t.env.store!(KIND_DATA, KIND).rows("spend")).length, 0);
  t.device.background = true;
  await t.bg.tick();
  await settle();
  assert.equal((await t.env.store!(KIND_DATA, KIND).rows("spend")).length, 4);
});

test("the files already in the folder are read in as soon as the kind is allowed, not a tick later", async () => {
  const t = fakeBackground({ [KIND]: { fm: SPEND } }, {}, { seen: true });
  t.f.others.set("Inbox/Bank/nov.csv", CSV);
  await t.bg.start();
  await settle();
  assert.equal((await t.env.store!(KIND_DATA, KIND).rows("spend")).length, 0, "not allowed yet");
  t.grants[KIND] = ["read:Inbox/Bank"];
  t.bg.opened(KIND);
  await settle();
  assert.equal((await t.env.store!(KIND_DATA, KIND).rows("spend")).length, 4);
  assert.ok(t.notices.includes("Imported 4 rows from nov.csv into Spend"), t.notices.join("\n"));
});

test("the command's import reads the file a person picks, under the map they pick", async () => {
  const t = fakeBackground({ [KIND]: { fm: { ...SPEND, import: { bank: { amount: "-Amount", at: "Posted Date" } } } } });
  await t.bg.start();
  t.f.others.set("Downloads/nov.csv", CSV);
  const r = await t.bg.importFile(KIND, "bank", "Downloads/nov.csv", "you");
  assert.ok(!("error" in r));
  assert.equal(r.added, 4, "two rows that hold the same are still two rows");
  assert.deepEqual(await t.bg.importFile(KIND, "card", "Downloads/nov.csv", "you"), { error: "Spend has no import called card" });
});

test("an import's where reads the file's columns, as a panel's where reads fields, before anything is mapped; what it leaves out is counted and told", async () => {
  const kind = { ...SPEND, import: { bank: { ...SPEND.import.bank, where: { Amount: "< 0" } } } };
  const r = readImports(kind.import, FIELDS);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.maps[0].where, { Amount: "< 0" });
  assert.deepEqual(readImports({ bank: { at: "Date", where: "Amount < 0" }, card: { at: "Date", where: { Amount: ["< 0"] } } }, FIELDS).errors, [
    "import.bank: where must be a set of column: condition, e.g. where: {Amount: \"< 0\"}",
    "import.card: where must be a set of column: condition, e.g. where: {Amount: \"< 0\"}",
  ]);
  // A column the map doesn't read can still pick rows: a pay cheque is money in.
  const picked = importRows("spend", readImports({ bank: { at: "Posted Date", memo: "Description", where: { Description: "!= PAYROLL", Amount: "< 0" } } }, FIELDS).maps[0], FIELDS, [
    { "Posted Date": "11/17/2026", Description: "CORNER CAFE", Amount: "-14.50" },
    { "Posted Date": "11/18/2026", Description: "PAYROLL", Amount: "2,400.00" },
    { "Posted Date": "11/18/2026", Description: "REFUND", Amount: "3.10" },
    { Description: "NO DATE", Amount: "-1" },
  ]);
  assert.deepEqual(picked.rows.map((x) => x.row.memo), ["CORNER CAFE"]);
  assert.deepEqual([picked.left, picked.skipped], [2, ["row 4 has no Posted Date"]], "a row left out isn't a row that couldn't be read");
  // `where` reads money as the fields do: a bank that writes a currency sign still has money out.
  const signed = importRows("spend", readImports({ bank: { at: "Posted Date", amount: "-Amount", memo: "Description", where: { Amount: "< 0" } } }, FIELDS).maps[0], FIELDS, [
    { "Posted Date": "11/17/2026", Description: "CORNER CAFE", Amount: "-$14.50" },
    { "Posted Date": "11/18/2026", Description: "CITY POWER", Amount: "-€1,082.10" },
    { "Posted Date": "11/18/2026", Description: "PAYROLL", Amount: "$2,400.00" },
  ]);
  assert.deepEqual(signed.rows.map((x) => [x.row.memo, x.row.amount]), [["CORNER CAFE", 14.5], ["CITY POWER", 1082.1]]);
  assert.equal(signed.left, 1, "only the pay cheque is left out");

  const t = fakeEnv({ [KIND]: { fm: kind } });
  const spec = readSpec(kind, { notes: t.env.notes, path: KIND })!.spec!;
  const store = t.env.store!(KIND_DATA, KIND);
  const done = await runImport({ store, now: () => t.env.now() }, spec.kind!, spec.kind!.imports[0], { path: "Inbox/Bank/nov.csv", text: CSV });
  assert.deepEqual([done.added, done.left], [3, 1]);
  assert.deepEqual((await store.rows("spend")).map((x) => x.memo), ["CORNER CAFE", "CORNER CAFE", "CITY POWER"]);
  assert.equal(importedText(done, "Spend", "nov.csv"), "Imported 3 rows from nov.csv into Spend, skipped 1");
  const again = await runImport({ store, now: () => t.env.now() }, spec.kind!, spec.kind!.imports[0], { path: "Inbox/Bank/nov.csv", text: CSV });
  assert.equal(importedText(again, "Spend", "nov.csv"), "Nothing new in nov.csv for Spend, skipped 1; 3 rows already imported");
});

test("an imported time is the same text, and its row the same id, on every device: a calendar's time in its own zone's clock and offset, an ISO time with its own, a floating time as written", async () => {
  const fields = { title: "text" } as Record<string, string | string[]>;
  const [cal] = readImports({ cal: { at: "start", title: "summary" } }, fields).maps;
  const ics = [
    "BEGIN:VCALENDAR",
    "BEGIN:VEVENT", "UID:1", "DTSTART:20261119T233000Z", "SUMMARY:Dentist", "END:VEVENT",
    "BEGIN:VEVENT", "UID:2", "DTSTART;TZID=America/Los_Angeles:20261119T153000", "SUMMARY:Call", "END:VEVENT",
    "BEGIN:VEVENT", "UID:3", "DTSTART:20261120T090000", "SUMMARY:Gym", "END:VEVENT",
    "END:VCALENDAR", "",
  ].join("\r\n");
  const seen: { id?: string; row: Record<string, unknown> }[] = [];
  const store = { dataPath: "Kinds/Visit data.md", batch: async (edits: { id?: string; row: Record<string, unknown> }[]) => edits.map((e) => (seen.push({ id: e.id, row: e.row }), { row: e.row })) } as never;
  await runImport({ store, now: () => new Date(2026, 10, 18, 12) }, { name: "visit", fields }, cal, { path: "Inbox/cal.ics", text: ics });
  // Run under three time zones (npm run test:tz): the same text, and so the same ids, in each.
  assert.deepEqual(seen.map((s) => s.row.at), ["2026-11-19T15:30-08:00", "2026-11-19T23:30+00:00", "2026-11-20T09:00"]);
  assert.deepEqual(seen.map((s) => s.id), ["272a0ede2dced258", "382fb74acdbb8eb8", "bf50f30c73901dbe"]);

  // A JSON export's times, read as stamps, pair on the day of their own clock wherever they are read.
  const [json] = readImports({ j: { at: "time", amount: "amount" } }, FIELDS).maps;
  const r = importRows("spend", json, FIELDS, [{ time: "2026-11-19T23:30:00Z", amount: 12 }, { time: "2026-11-19 08:05:59", amount: 3 }, { time: "Nov 19 2026", amount: 1 }]);
  assert.deepEqual(r.rows.map((x) => x.row.at), ["2026-11-19T23:30+00:00", "2026-11-19T08:05"]);
  assert.deepEqual(r.skipped, ["row 3: time isn't a date"]);
});

test("an import's ids name its map: the same charge in two accounts on one day is two rows; a later export of the same account that overlaps adds nothing new", async () => {
  const maps = readImports({ checking: { at: "Posted Date", amount: "-Amount", memo: "Description" }, card: { at: "Posted Date", amount: "-Amount", memo: "Description" } }, FIELDS).maps;
  const rec = [{ "Posted Date": "11/17/2026", Description: "CORNER CAFE", Amount: -14.5 }];
  const [checking, card] = maps.map((m) => importRows("spend", m, FIELDS, rec).rows[0].id);
  assert.notEqual(checking, card);
  const t = fakeEnv({ [KIND]: { fm: SPEND } });
  const store = t.env.store!(KIND_DATA, KIND);
  const [bank] = readImports(SPEND.import, FIELDS).maps;
  const first = await runImport({ store, now: () => new Date(2026, 10, 18, 12) }, { name: "spend", fields: FIELDS }, bank, { path: "Inbox/Bank/Checking 2026-11-15.csv", text: CSV });
  const later = await runImport({ store, now: () => new Date(2026, 10, 18, 12) }, { name: "spend", fields: FIELDS }, bank, { path: "Inbox/Bank/Checking 2026-11-18.csv", text: CSV });
  assert.deepEqual([first.added, later.added, later.there], [4, 0, 4]);
});

/** A bank's OFX 1 export, in SGML: header lines, then tags with a value and no end tag. Its last transaction has no end tag either. */
const OFX_1 = [
  "OFXHEADER:100", "DATA:OFXSGML", "VERSION:102", "SECURITY:NONE", "ENCODING:USASCII", "CHARSET:1252", "COMPRESSION:NONE", "OLDFILEUID:NONE", "NEWFILEUID:NONE", "",
  "<OFX>",
  "<SIGNONMSGSRSV1><SONRS><STATUS><CODE>0<SEVERITY>INFO</STATUS><DTSERVER>20261120083000[-5:EST]<LANGUAGE>ENG<INTU.BID>3000</SONRS></SIGNONMSGSRSV1>",
  "<BANKMSGSRSV1><STMTTRNRS><TRNUID>1<STMTRS><CURDEF>USD",
  "<BANKACCTFROM><BANKID>000000000<ACCTID>0000<ACCTTYPE>CHECKING</BANKACCTFROM>",
  "<BANKTRANLIST>",
  "<DTSTART>20261101",
  "<DTEND>20261120",
  "<STMTTRN>", "<TRNTYPE>DEBIT", "<DTPOSTED>20261117120000[-5:EST]", "<TRNAMT>-14.50", "<FITID>2026111701", "<NAME>CORNER CAFE", "<MEMO>CARD 1234", "</STMTTRN>",
  "<STMTTRN>", "<TRNTYPE>DEBIT", "<DTPOSTED>20261118", "<TRNAMT>-82.10", "<FITID>2026111802", "<NAME>CITY POWER &amp; LIGHT", "</STMTTRN>",
  "<STMTTRN>", "<TRNTYPE>CREDIT", "<DTPOSTED>20261118000000.000", "<TRNAMT>2400.00", "<FITID>2026111803", "<NAME>PAYROLL",
  "</BANKTRANLIST>",
  "<LEDGERBAL><BALAMT>1234.56<DTASOF>20261120</LEDGERBAL>",
  "</STMTRS></STMTTRNRS></BANKMSGSRSV1>",
  "</OFX>", "",
].join("\r\n");

/** A card's OFX 2 export, in XML: every tag ends, and a payee is a group of its own. */
const OFX_2 = `<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<?OFX OFXHEADER="200" VERSION="220" SECURITY="NONE" OLDFILEUID="NONE" NEWFILEUID="NONE"?>
<OFX>
  <CREDITCARDMSGSRSV1>
    <CCSTMTTRNRS>
      <CCSTMTRS>
        <BANKTRANLIST>
          <DTSTART>20261101</DTSTART>
          <STMTTRN>
            <TRNTYPE>DEBIT</TRNTYPE>
            <DTPOSTED>20261119233000.000[+5.5:IST]</DTPOSTED>
            <TRNAMT>-6.75</TRNAMT>
            <FITID>CC-991</FITID>
            <PAYEE><NAME>BLUE DOOR CAFE</NAME><CITY>Pune</CITY></PAYEE>
            <MEMO>Coffee &lt;2 cups&gt;</MEMO>
          </STMTTRN>
          <STMTTRN>
            <TRNTYPE>DEBIT</TRNTYPE>
            <DTPOSTED>20261120090000[-3.5:NST]</DTPOSTED>
            <TRNAMT>-18.00</TRNAMT>
            <FITID>CC-992</FITID>
            <NAME>CITYPARK GARAGE</NAME>
          </STMTTRN>
        </BANKTRANLIST>
      </CCSTMTRS>
    </CCSTMTTRNRS>
  </CREDITCARDMSGSRSV1>
</OFX>
`;

test("an OFX file's transactions are its rows, by their tags, in OFX 1's SGML and OFX 2's XML alike, with or without the file's type", async () => {
  const { parseBody } = await import("../src/data.ts");
  const now = new Date(2026, 10, 20, 12);
  const one = [
    { TRNTYPE: "DEBIT", DTPOSTED: "2026-11-17T12:00-05:00", TRNAMT: "-14.50", FITID: "2026111701", NAME: "CORNER CAFE", MEMO: "CARD 1234" },
    { TRNTYPE: "DEBIT", DTPOSTED: "2026-11-18", TRNAMT: "-82.10", FITID: "2026111802", NAME: "CITY POWER & LIGHT" },
    { TRNTYPE: "CREDIT", DTPOSTED: "2026-11-18T00:00", TRNAMT: "2400.00", FITID: "2026111803", NAME: "PAYROLL" },
  ];
  assert.deepEqual(parseBody(OFX_1, "application/x-ofx", now), one);
  assert.deepEqual(parseBody(OFX_1, "", now), one, "known by its header");
  const two = [
    { TRNTYPE: "DEBIT", DTPOSTED: "2026-11-19T23:30+05:30", TRNAMT: "-6.75", FITID: "CC-991", NAME: "BLUE DOOR CAFE", CITY: "Pune", MEMO: "Coffee <2 cups>" },
    { TRNTYPE: "DEBIT", DTPOSTED: "2026-11-20T09:00-03:30", TRNAMT: "-18.00", FITID: "CC-992", NAME: "CITYPARK GARAGE" },
  ];
  assert.deepEqual(parseBody(OFX_2, "", now), two, "known by its OFX root");
  assert.deepEqual(parseBody("<OFX><BANKTRANLIST></BANKTRANLIST></OFX>", "", now), [], "a statement with no transactions");
});

test("an .ofx file that is empty, isn't OFX or is cut short imports nothing and says why, from a folder and from the command; one with no transactions says it has no rows", async () => {
  const ofx = { ...SPEND, import: { ofx: { folder: "Inbox/Bank", at: "DTPOSTED", amount: "-TRNAMT", memo: "NAME", where: { TRNAMT: "< 0" } } } };
  const t = fakeBackground({ [KIND]: { fm: ofx } });
  await t.bg.start();
  const cut = OFX_1.slice(0, OFX_1.indexOf("<NAME>CITY POWER"));
  for (const [name, text] of [["Empty.ofx", ""], ["Garbage.ofx", "this is not an ofx file"], ["Truncated.ofx", cut]]) {
    t.f.others.set(`Inbox/Bank/${name}`, text);
    t.changed(`Inbox/Bank/${name}`);
  }
  await settle();
  assert.equal((await t.env.store!(KIND_DATA, KIND).rows("spend")).length, 0);
  // Each change to the folder reads it whole again, but a file it can't read is told once, until what it says changes.
  const told = [
    "Spend: couldn't import Empty.ofx: it isn't an OFX file",
    "Spend: couldn't import Garbage.ofx: it isn't an OFX file",
    "Spend: couldn't import Truncated.ofx: it ends before </OFX>, so it may be cut short",
  ];
  assert.deepEqual(t.notices.filter((n) => n.includes("import")).sort(), told);
  t.f.others.set("Inbox/Bank/Checking.ofx", OFX_1);
  t.changed("Inbox/Bank/Checking.ofx");
  await settle();
  assert.deepEqual(t.notices.filter((n) => n.includes("couldn't import")).sort(), told);
  t.f.others.set("Inbox/Bank/Empty.ofx", "still not ofx");
  t.f.others.set("Inbox/Bank/Truncated.ofx", OFX_1);
  t.changed("Inbox/Bank/Truncated.ofx");
  await settle();
  assert.deepEqual(t.notices.filter((n) => n.includes("couldn't import")).sort(), told, "the same error again, and a file mended, say nothing more");
  t.f.others.set("Inbox/Bank/Truncated.ofx", cut);
  t.changed("Inbox/Bank/Truncated.ofx");
  await settle();
  assert.equal(t.notices.filter((n) => n.includes("Truncated.ofx: it ends")).length, 2, "a file that breaks again after it was read is told again");
  assert.deepEqual(await t.bg.importFile(KIND, "ofx", "Inbox/Bank/Garbage.ofx", "you"), { error: "it isn't an OFX file" });
  t.f.others.set("Downloads/NoTxns.ofx", "<OFX><BANKTRANLIST></BANKTRANLIST></OFX>");
  const none = await t.bg.importFile(KIND, "ofx", "Downloads/NoTxns.ofx", "you");
  assert.ok(!("error" in none));
  assert.equal(importedText(none, "Spend", "NoTxns.ofx"), "No rows in NoTxns.ofx for Spend");
});

test("an import way reads .ofx and .qfx files by their tags: a date with its offset, a where on TRNAMT, a sign turned", async () => {
  const [ofx] = readImports({ ofx: { folder: "Inbox/Bank", at: "DTPOSTED", amount: "-TRNAMT", memo: "NAME", where: { TRNAMT: "< 0" } } }, FIELDS).maps;
  const seen: Record<string, unknown>[] = [];
  const store = { dataPath: KIND_DATA, batch: async (edits: { row: Record<string, unknown> }[]) => edits.map((e) => (seen.push(e.row), { row: e.row })) } as never;
  const now = () => new Date(2026, 10, 20, 12);
  const r = await runImport({ store, now }, { name: "spend", fields: FIELDS }, ofx, { path: "Inbox/Bank/Checking.ofx", text: OFX_1 });
  assert.deepEqual([r.added, r.left, r.skipped], [2, 1, []], "the pay cheque left out");
  assert.deepEqual(seen, [
    { at: "2026-11-17T12:00-05:00", amount: 14.5, memo: "CORNER CAFE", line: "attested" },
    { at: "2026-11-18", amount: 82.1, memo: "CITY POWER & LIGHT", line: "attested" },
  ]);
  await runImport({ store, now }, { name: "spend", fields: FIELDS }, ofx, { path: "Inbox/Bank/Card.QFX", text: OFX_2 });
  assert.deepEqual(seen.slice(2).map((row) => [row.at, row.amount, row.memo]), [["2026-11-19T23:30+05:30", 6.75, "BLUE DOOR CAFE"], ["2026-11-20T09:00-03:30", 18, "CITYPARK GARAGE"]]);
  const { importable } = await import("../src/import.ts");
  assert.deepEqual(["a.ofx", "b.QFX", "c.csv", "d.txt"].map(importable), [true, true, true, false]);
});

test("an import way's id names the column of the file's own id: a later export where the bank revised a memo adds nothing, and a row without one takes the id of what it holds", async () => {
  const fields = { ...FIELDS };
  const ways = readImports({ ofx: { at: "DTPOSTED", amount: "-TRNAMT", memo: "NAME", id: "FITID", where: { TRNAMT: "< 0" } }, plain: { at: "DTPOSTED", amount: "-TRNAMT", memo: "NAME", where: { TRNAMT: "< 0" } } }, fields);
  assert.deepEqual(ways.errors, []);
  const [byId, plain] = ways.maps;
  assert.equal(byId.id, "FITID");
  const revised = OFX_1.replace("<NAME>CORNER CAFE", "<NAME>CORNER CAFE #12 DOWNTOWN");
  const t = fakeEnv({ [KIND]: { fm: SPEND } });
  const store = t.env.store!(KIND_DATA, KIND);
  const now = () => new Date(2026, 10, 20, 12);
  const read = (map: typeof byId, text: string, path: string) => runImport({ store, now }, { name: "spend", fields }, map, { path, text });
  assert.equal((await read(byId, OFX_1, "Inbox/Bank/nov-18.ofx")).added, 2);
  const again = await read(byId, revised, "Inbox/Bank/nov-20.ofx");
  assert.deepEqual([again.added, again.there], [0, 2], "the same FITIDs, so the same rows");
  assert.deepEqual((await store.rows("spend")).map((r) => r.memo), ["CORNER CAFE", "CITY POWER & LIGHT"], "the first memo stays");
  // Without id, a revised memo is a new row.
  await read(plain, OFX_1, "Inbox/Bank/nov-18.ofx");
  assert.equal((await read(plain, revised, "Inbox/Bank/nov-20.ofx")).added, 1);

  // A CSV's column, by its header. Two rows alike with their own ids are two rows; a row without one falls back to what it holds.
  const [csv] = readImports({ card: { at: "Date", amount: "-Amount", memo: "Description", id: "Transaction ID" } }, fields).maps;
  const records = [
    { Date: "2026-11-17", Description: "CORNER CAFE", Amount: -4.5, "Transaction ID": "T-1" },
    { Date: "2026-11-17", Description: "CORNER CAFE", Amount: -4.5, "Transaction ID": "T-2" },
    { Date: "2026-11-18", Description: "BOOKSHOP", Amount: -18, "Transaction ID": "" },
    { Date: "2026-11-18", Description: "BOOKSHOP REFUND MEMO", Amount: -3, "Transaction ID": "T-1" },
  ];
  const ids = importRows("spend", csv, fields, records).rows.map((r) => r.id);
  assert.equal(new Set(ids.slice(0, 3)).size, 3);
  assert.equal(ids[3], ids[0], "the same id is the same row, whatever it holds");
  assert.equal(ids[2], importRows("spend", { ...csv, id: undefined }, fields, [records[2]]).rows[0].id, "no id: the id of what it holds");
  // Two ways' ids never meet, though their files give the same id.
  const [other] = readImports({ other: { at: "Date", amount: "-Amount", memo: "Description", id: "Transaction ID" } }, fields).maps;
  assert.notEqual(importRows("spend", other, fields, records).rows[0].id, ids[0]);
  assert.deepEqual(readImports({ x: { at: "Date", id: "" } }, fields).errors, ["import.x: id must name the column of the file that holds the id of each row, e.g. id: FITID"]);
});

test("a way given an id after it was used adds none of the rows it added before again, by the ids of what they hold; a new row comes in", async () => {
  const fields = { ...FIELDS };
  const [byId] = readImports({ ofx: { at: "DTPOSTED", amount: "-TRNAMT", memo: "NAME", id: "FITID", where: { TRNAMT: "< 0" } } }, fields).maps;
  const used = { ...byId, id: undefined };
  const t = fakeEnv({ [KIND]: { fm: SPEND } });
  const store = t.env.store!(KIND_DATA, KIND);
  const now = () => new Date(2026, 10, 20, 12);
  const read = (map: typeof byId, text: string, path: string) => runImport({ store, now }, { name: "spend", fields }, map, { path, text });
  assert.equal((await read(used, OFX_1, "Inbox/Bank/nov-18.ofx")).added, 2);
  const later = OFX_1.replace("</BANKTRANLIST>", ["<STMTTRN>", "<TRNTYPE>DEBIT", "<DTPOSTED>20261119", "<TRNAMT>-9.00", "<FITID>2026111904", "<NAME>BOOKSHOP", "</STMTTRN>", "</BANKTRANLIST>"].join("\r\n"));
  const r = await read(byId, later, "Inbox/Bank/nov-20.ofx");
  assert.deepEqual([r.added, r.there], [1, 2]);
  assert.deepEqual((await store.rows("spend")).map((row) => row.memo), ["CORNER CAFE", "CITY POWER & LIGHT", "BOOKSHOP"]);
  // What a kind not allowed yet says waits in its folder reads the same ids.
  const file = { path: "Inbox/Bank/nov-18.ofx", text: OFX_1 };
  assert.deepEqual(fileRowIds({ name: "spend", fields }, byId, file, now()).map((x) => x.was), fileRowIds({ name: "spend", fields }, used, file, now()).map((x) => x.id));
});

test("a source can be an .ofx or .qfx file in the vault: its transactions are the rows", async () => {
  const { sourceDef } = await import("../src/sources/registry.ts");
  const { DataLayer } = await import("../src/datalayer.ts");
  const { fakeHost } = await import("./support/fakes.ts");
  assert.deepEqual(["Finance/bank.ofx", "[[Finance/card.QFX]]"].map((s) => sourceDef(s).id), ["file", "file"]);
  const f = fakeHost({ "Finance/bank.ofx": { raw: OFX_1 } });
  const p = readSpec({ app: "x", view: "table", source: "Finance/bank.ofx", where: { TRNAMT: "< 0" } })!.spec!.panels[0].panel;
  const rows = await new DataLayer(f.host).panelData(p.source, p, { appPath: "Apps/X.md", dataPath: "Apps/X data.md" }, { ttlMs: 0, now: new Date(2026, 10, 20, 12) }) as Record<string, unknown>[];
  assert.deepEqual(rows.map((r) => [r.DTPOSTED, r.NAME]), [["2026-11-17T12:00-05:00", "CORNER CAFE"], ["2026-11-18", "CITY POWER & LIGHT"]]);
});

test("a row a way added before it had its id, and then deleted, stays out once the way has it: the import adds nothing, and no file is said to wait", async () => {
  const kind = { ...SPEND, import: { bank: { ...SPEND.import.bank, id: "Ref" } } };
  const app = { app: "B", panels: [{ view: "reconcile", source: "[[Spend]]", empty: "Nothing waits." }] };
  const t = fakeEnv({ [KIND]: { fm: kind }, "Apps/B.md": { fm: app } });
  const spec = readSpec(kind, { notes: t.env.notes, path: KIND })!.spec!;
  const byId = spec.kind!.imports[0];
  const file = { path: "Inbox/Bank/nov.csv", text: ["Posted Date,Description,Amount,Ref", "11/17/2026,CORNER CAFE,-14.50,R-1", "11/18/2026,CITY POWER,-82.10,R-2", ""].join("\n") };
  t.f.others.set(file.path, file.text);
  const store = t.env.store!(KIND_DATA, KIND);
  const deps = { store, now: () => t.env.now() };
  assert.equal((await runImport(deps, spec.kind!, { ...byId, id: undefined }, file)).added, 2);
  const [cafe, power] = await store.rows("spend");
  assert.ok("row" in (await store.set("spend", { id: rowIdOf(cafe), shown: cafe }, "line", undefined)), "accepted");
  assert.ok("row" in (await store.delete("spend", { id: rowIdOf(power), shown: power })));
  // Spend isn't allowed yet: Budget-like apps say when a file in its folder holds rows it lacks.
  const root = document.createElement("div");
  document.body.appendChild(root);
  const c = new AppController(root, "Apps/B.md", t.env);
  started.push(c);
  c.load();
  await settle();
  assert.equal(root.querySelector(".gz-empty")?.textContent, "Nothing waits.");
  const r = await runImport(deps, spec.kind!, byId, file);
  assert.deepEqual([r.added, r.there, r.gone], [0, 1, 1]);
  assert.deepEqual((await store.rows("spend")).map((row) => row.memo), ["CORNER CAFE"]);
});

test("lists kept in a note's properties take an add whose earlier id a row has for that row too", async () => {
  const { frontmatterStore } = await import("../src/datastore.ts");
  const fm: Record<string, unknown> = {};
  const store = frontmatterStore(KIND_DATA, async (_p, fn) => fn(fm), () => fm);
  await store.batch([{ op: "add", list: "spend", row: { amount: 4 }, id: "held" }]);
  assert.deepEqual(await store.batch([{ op: "add", list: "spend", row: { amount: 4 }, id: "own", was: "held" }]), [{ row: { amount: 4 }, already: "there" }]);
  assert.equal((fm.spend as unknown[]).length, 1);
});
