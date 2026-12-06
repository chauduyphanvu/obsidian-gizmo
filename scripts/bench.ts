/**
 * Reproducible CPU & memory benchmark suite for obsidian-gizmo.
 *
 * Usage:
 *   npm run bench                                  # run and print table
 *   npm run bench -- --save /tmp/baseline.json     # save JSON snapshot
 *   npm run bench -- --compare /tmp/baseline.json  # compare against baseline
 */
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import v8 from "node:v8";
import { document } from "../test/support/dom.ts";
import { fakeBackground, fakeHost } from "../test/support/fakes.ts";
import { parseYaml } from "../test/support/yaml.ts";
import { AppController, type AppEnv } from "../src/app.ts";
import { parseCSV } from "../src/data.ts";
import { DataLayer } from "../src/datalayer.ts";
import { fileDep, notesDep } from "../src/deps.ts";
import { formatWith } from "../src/format.ts";
import { guess, type Field } from "../src/guess.ts";
import { suggestionsAt } from "../src/hints.ts";
import { Clock, eventLine, fold, type LedgerEvent } from "../src/ledger.ts";
import { Ledger } from "../src/ledger-store.ts";
import { LensIndex } from "../src/lenses.ts";
import { matchRows, reconcileOf, type MatchRule } from "../src/match.ts";
import { compilePipeline } from "../src/pipeline.ts";
import { base } from "../src/sources/base.ts";
import { parseFeed } from "../src/sources/feed.ts";
import { parseICS } from "../src/sources/ics.ts";
import { readSpec, type Panel } from "../src/spec.ts";
import { isStamp, periodStart, shiftPeriod, shownStamp, toTime, wallTime } from "../src/time.ts";
import { VIEW_DEFS, type PanelCtx } from "../src/views/registry.ts";

interface BenchEntry {
  category: string;
  name: string;
  medianMs: number;
  p95Ms: number;
  meanMs: number;
  allocKB: number;
  retainedKB: number;
  digest: string;
}

interface MemoryProbe {
  name: string;
  valueKB: number;
  unit: string;
}

interface Snapshot {
  timestamp: string;
  node: string;
  results: BenchEntry[];
  memory: MemoryProbe[];
  bundles: { mainBytes: number; gizmodBytes: number };
}

function gcNow(): void {
  const g = globalThis as { gc?: () => void };
  if (typeof g.gc === "function") {
    g.gc();
    g.gc();
  }
}

const results: BenchEntry[] = [];
const memoryProbes: MemoryProbe[] = [];

async function bench(
  category: string,
  name: string,
  fn: () => string | number | Promise<string | number>,
  opts: { warmup?: number; iters?: number } = {},
): Promise<void> {
  const warmup = opts.warmup ?? 2;
  const iters = opts.iters ?? 7;

  let lastDigest = "";
  for (let i = 0; i < warmup; i++) {
    lastDigest = String(await fn());
  }

  gcNow();
  const heapBefore = process.memoryUsage().heapUsed;

  const times: number[] = [];
  const allocs: number[] = [];

  for (let i = 0; i < iters; i++) {
    gcNow();
    const h0 = process.memoryUsage().heapUsed;
    const t0 = performance.now();
    lastDigest = String(await fn());
    const t1 = performance.now();
    const h1 = process.memoryUsage().heapUsed;
    times.push(t1 - t0);
    allocs.push(Math.max(0, h1 - h0));
  }

  gcNow();
  const heapAfter = process.memoryUsage().heapUsed;

  times.sort((a, b) => a - b);
  allocs.sort((a, b) => a - b);
  const medianMs = times[Math.floor(times.length / 2)];
  const p95Ms = times[Math.min(times.length - 1, Math.floor(times.length * 0.95))];
  const meanMs = times.reduce((a, b) => a + b, 0) / times.length;
  const allocKB = allocs[Math.floor(allocs.length / 2)] / 1024;
  const retainedKB = (heapAfter - heapBefore) / 1024;

  results.push({ category, name, medianMs, p95Ms, meanMs, allocKB, retainedKB, digest: lastDigest });
}

// ============================================================================
// Fixtures (deterministic, zero randomness)
// ============================================================================
const NOW = new Date(2026, 10, 18, 12, 0);
const categories = ["Food", "Rent", "Transit", "Coffee", "Books", "Gear", "Utilities", "Travel"];

const stamps50k: string[] = [];
for (let i = 0; i < 50_000; i++) {
  const day = 1 + (i % 28);
  const month = 1 + (Math.floor(i / 28) % 12);
  const yr = 2020 + Math.floor(i / 336);
  const hr = i % 24;
  const min = (i * 7) % 60;
  stamps50k.push(
    `${yr}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}T${String(hr).padStart(2, "0")}:${String(min).padStart(2, "0")}-05:00`,
  );
}

const yrStamps = Array.from({ length: 2_500 }, (_, i) => {
  const d = new Date(2026, 0, 1 + (i % 360), 9 + (i % 12), (i * 7) % 60);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}T${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}-05:00`;
});

const rows10k = Array.from({ length: 10_000 }, (_, i) => ({
  at: stamps50k[i],
  amount: 5 + ((i * 17) % 250) + (i % 100) / 100,
  tax: 1 + (i % 15),
  category: categories[i % categories.length],
  merchant: `Merchant ${i % 120}`,
  status: i % 5 === 0 ? "pending" : "done",
}));

const fieldsDef: Record<string, string | string[]> = {
  merchant: "text",
  amount: "number",
  category: categories,
  account: ["Checking", "Card", "Cash"],
};

const logged2k = Array.from({ length: 2_000 }, (_, i) => ({
  at: yrStamps[i],
  amount: 10 + (i % 200),
  merchant: `vendor${i % 80} store${i % 40}`,
  category: categories[i % categories.length],
  account: i % 2 === 0 ? "Checking" : "Card",
  _id: `l-${i}`,
}));

const attested500 = Array.from({ length: 500 }, (_, i) => ({
  at: yrStamps[(i * 3) % 2000],
  amount: 10 + (((i * 3) % 2000) % 200),
  merchant: `vendor${(i * 3) % 80} store${(i * 3) % 40}`,
  line: "attested",
  _id: `a-${i}`,
}));

const planned200 = Array.from({ length: 200 }, (_, i) => ({
  at: yrStamps[i],
  amount: 500 + i,
  merchant: `bill${i}`,
  category: categories[i % categories.length],
  line: "planned",
  _id: `p-${i}`,
}));

const unmatchedImported200 = Array.from({ length: 200 }, (_, i) => ({
  at: yrStamps[i],
  amount: 9999 + i,
  merchant: `brandnewshop${i} unfamiliarword${i}`,
  line: "attested",
  _id: `u-${i}`,
}));

const matchRule: MatchRule = { at: { kind: "days", days: 2 }, amount: { kind: "exact" } };
const guessFields: Field[] = Object.entries(fieldsDef);

// ============================================================================
// 1. Time
// ============================================================================
await bench("1. Time", "toTime + wallTime + shownStamp (50k stamps)", () => {
  let acc = 0;
  for (let i = 0; i < stamps50k.length; i++) {
    const s = stamps50k[i];
    if (isStamp(s)) acc += ((toTime(s) ?? 0) % 1000) + ((wallTime(s) ?? 0) % 1000);
    if (shownStamp(s)) acc++;
  }
  return acc;
});

await bench("1. Time", "periodStart + shiftPeriod local & zoned (10k calls)", () => {
  let acc = 0;
  const baseMs = NOW.getTime();
  for (let i = 0; i < 5_000; i++) {
    const t = baseMs - i * 86_400_000;
    acc += (periodStart(t, "month") % 100_000) + (shiftPeriod(t, "week", -1) % 100_000);
  }
  for (let i = 0; i < 1_000; i++) {
    const t = baseMs - i * 3_600_000;
    acc += (periodStart(t, "day", "America/New_York") % 100_000) + (shiftPeriod(t, "day", 1, "America/New_York") % 100_000);
  }
  return acc;
});

// ============================================================================
// 2. Compute & Format
// ============================================================================
await bench("2. Compute", "Pipeline compute+where+group(stacked)+sort+limit (10k rows)", () => {
  const pipe = compilePipeline(
    {
      where: { status: "done" },
      compute: {
        total: "round(amount + tax, 2)",
        age: "days(at, today())",
        delta: "amount - prev(amount)",
      },
      group: "at",
      per: "month",
      by: "category",
      agg: "sum",
      of: "total",
      sort: "-total",
      limit: 24,
    } as unknown as Parameters<typeof compilePipeline>[0],
    NOW,
  );
  const out = pipe(rows10k) as Record<string, unknown>[];
  return `${out.length}:${JSON.stringify(out[0]?.total ?? "")}`;
});

await bench("2. Compute", "Pipeline sort + limit 10 (10k rows)", () => {
  const pipe = compilePipeline({ sort: "-amount", limit: 10 }, NOW);
  const out = pipe(rows10k) as Record<string, unknown>[];
  return `${out.length}:${JSON.stringify(out[0]?.amount ?? "")}:${JSON.stringify(out[9]?.amount ?? "")}`;
});

await bench("2. Compute", "Format display datetime + currency (5k cells)", () => {
  let len = 0;
  for (let i = 0; i < 5_000; i++) {
    len += formatWith(rows10k[i].at, "datetime", NOW).length;
    len += formatWith(rows10k[i].amount, "$0,0.00", NOW).length;
  }
  return len;
});

// ============================================================================
// 3. Match & Guess
// ============================================================================
await bench("3. Match/Guess", "matchRows (500 attested x 2,000 logged)", () => {
  const m = matchRows(attested500, logged2k, matchRule);
  return `${m.pairs.length}:${m.attestedOnly.length}:${m.loggedTwice.length}`;
}, { warmup: 1, iters: 5 });

await bench("3. Match/Guess", "reconcileOf + choicesOf (200 unmatched x 2k logged)", () => {
  const r = reconcileOf([...logged2k, ...planned200, ...unmatchedImported200], matchRule, fieldsDef);
  return `${r?.counts.attestedOnly ?? 0}:${r?.open.length ?? 0}`;
}, { warmup: 1, iters: 5 });

await bench("3. Match/Guess", "addLine guess() x 20 keystrokes on 2k rows (miss scan)", () => {
  let hits = 0;
  for (let k = 0; k < 20; k++) {
    const r = guess(logged2k, guessFields, ["category", categories], { merchant: `newcoffee${k} bakery` });
    if (r) hits++;
  }
  return hits;
});

// ============================================================================
// 4. Ledger & Replay
// ============================================================================
const clk = new Clock();
const events5k: LedgerEvent[] = [];
const rowIds: string[] = [];
for (let i = 0; i < 4_000; i++) {
  const t = clk.next(new Date(2026, 0, 1, 0, 0).getTime() + i * 3600_000);
  const row = `r${i}`;
  rowIds.push(row);
  events5k.push({ d: "devA", t, op: "add", l: "expenses", row, v: { at: stamps50k[i], amount: 10 + (i % 100), category: categories[i % categories.length] } });
}
for (let i = 0; i < 600; i++) {
  const t = clk.next(new Date(2026, 6, 1, 0, 0).getTime() + i * 3600_000);
  events5k.push({ d: "devA", t, op: "set", l: "expenses", row: rowIds[i], f: "amount", from: 10 + (i % 100), v: 99 + i });
}
for (let i = 0; i < 400; i++) {
  const t = clk.next(new Date(2026, 8, 1, 0, 0).getTime() + i * 3600_000);
  events5k.push({ d: "devA", t, op: "del", l: "expenses", row: rowIds[1000 + i] });
}
const shuffled5k = [...events5k.slice(2500), ...events5k.slice(0, 2500)];

await bench("4. Ledger", "fold 5,000 events (4k add, 600 set, 400 del)", () => {
  const res = fold(shuffled5k);
  return res.lists.get("expenses")?.rows.length ?? 0;
});

await bench("4. Ledger", "100 incremental writes + simulated modify + state()", async () => {
  const f = fakeHost({ "Apps/Expenses data.md": { fm: { expenses: [] } } });
  const logPath = "Apps/Expenses data/log/devA-2026-11.jsonl";
  const seedText = events5k.slice(0, 1500).map(eventLine).join("");
  await f.host.writeFile!(logPath, seedText);
  const ledger = new Ledger(
    {
      filesIn: (folder) => f.host.filesIn!(folder),
      readFile: (path) => f.host.readFile(path),
      append: (path, text) => f.host.append!(path, text),
      writeFile: (path, text) => f.host.writeFile!(path, text),
      frontmatter: (path) => f.host.frontmatter(path),
      size: (path) => f.host.fileSize?.(path),
    },
    () => "devA",
    () => NOW.getTime(),
  );
  await ledger.state("Apps/Expenses data.md");
  let count = 0;
  for (let i = 0; i < 100; i++) {
    await ledger.write("Apps/Expenses data.md", [
      { op: "add", l: "expenses", row: `inc-${i}`, v: { at: stamps50k[i], amount: i } },
    ]);
    ledger.fileChanged(logPath);
    const st = await ledger.state("Apps/Expenses data.md");
    count = st.lists.get("expenses")?.rows.length ?? 0;
  }
  return count;
}, { warmup: 1, iters: 5 });

const notes1k: Record<string, { fm?: Record<string, unknown>; tags?: string[]; raw?: string }> = {
  "Apps/Expenses.md": { fm: { app: "Expenses", view: "number", source: "expenses", agg: "sum", field: "amount" } },
  "Apps/Expenses data.md": { fm: { expenses: [] } },
};
for (let i = 0; i < 1_000; i++) {
  notes1k[`Notes/Note ${i}.md`] = {
    fm: { status: i % 3 === 0 ? "done" : "open", priority: (i % 5) + 1, due: stamps50k[i] },
    tags: [`#project/p${i % 10}`, i % 2 === 0 ? "#work" : "#home"],
  };
}

await bench("4. Ledger", "Replay setAt() x 60 steps (1k vault + 2k ledger events)", async () => {
  const f = fakeHost(notes1k);
  const logPath = "Apps/Expenses data/log/devA-2026-01.jsonl";
  await f.host.writeFile!(logPath, events5k.slice(0, 2000).map(eventLine).join(""));
  const tStart = new Date(2026, 0, 1, 0, 0).getTime();
  const data = new DataLayer(f.host, { at: tStart });
  let total = 0;
  for (let s = 1; s <= 60; s++) {
    data.setAt(tStart + s * 30 * 3600_000);
    total += data.notes("#work").length;
    const st = await data.ledger!.state("Apps/Expenses data.md");
    total += st.lists.get("expenses")?.rows.length ?? 0;
  }
  return total;
}, { warmup: 1, iters: 5 });

// ============================================================================
// 5. Sources
// ============================================================================
const notes2k: Record<string, { fm?: Record<string, unknown>; tags?: string[]; raw?: string }> = {
  "Views/Work.base": {
    raw: `filters:\n  and:\n    - file.hasTag("work")\n    - status == "open"\n    - priority >= 3\n`,
  },
};
for (let i = 0; i < 2_000; i++) {
  notes2k[`Notes/N${i}.md`] = {
    fm: { status: i % 3 === 0 ? "done" : "open", priority: (i % 5) + 1, owner: `u${i % 10}` },
    tags: [i % 2 === 0 ? "#work/alpha" : "#home"],
  };
}
const fBase = fakeHost(notes2k);
const dlBase = new DataLayer(fBase.host);

await bench("5. Sources", "base.load across 2,000 notes x 5 loads", async () => {
  let n = 0;
  for (let i = 0; i < 5; i++) {
    const rows = (await base.load(
      { view: "table", source: "Views/Work.base" },
      { appPath: "Apps/A.md", dataPath: "Apps/A data.md" },
      dlBase,
      { ttlMs: 60_000, now: NOW },
    )) as unknown[];
    n += rows.length;
  }
  return n;
});

const icsLines = ["BEGIN:VCALENDAR", "VERSION:2.0"];
for (let i = 0; i < 50; i++) {
  icsLines.push(
    "BEGIN:VEVENT",
    `UID:ev-${i}@example.com`,
    `SUMMARY:Standup ${i}`,
    `DTSTART;TZID=America/New_York:2021010${1 + (i % 7)}T093000`,
    `DTEND;TZID=America/New_York:2021010${1 + (i % 7)}T100000`,
    i % 3 === 0 ? "RRULE:FREQ=DAILY;INTERVAL=1" : "RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR",
    "END:VEVENT",
  );
}
icsLines.push("END:VCALENDAR");
const icsText = icsLines.join("\r\n");

await bench("5. Sources", "parseICS (50 zoned recurring events, 5yr history)", () => {
  return parseICS(icsText, NOW, true).length;
}, { warmup: 1, iters: 5 });

const feedItems: string[] = [];
for (let i = 0; i < 500; i++) {
  feedItems.push(`<item>
    <title>Article headline number ${i} about performance &amp; caching</title>
    <link>https://example.com/posts/${i}</link>
    <guid>post-${i}</guid>
    <pubDate>Wed, 18 Nov 2026 12:${String(i % 60).padStart(2, "0")}:00 GMT</pubDate>
    <dc:creator>Author ${i % 20}</dc:creator>
    <description><![CDATA[<p>This is a <b>rich HTML</b> summary for post ${i} with <a href="https://example.com">links</a> and lots of body text repeated here to simulate real RSS payloads. ${"lorem ipsum dolor sit amet ".repeat(15)}</p>]]></description>
  </item>`);
}
const feedXml = `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>Feed</title>${feedItems.join("\n")}</channel></rss>`;

await bench("5. Sources", "parseFeed (500-item RSS feed)", () => {
  return parseFeed(feedXml).length;
});

const csvLines = ["date,merchant,category,amount,notes"];
for (let i = 0; i < 10_000; i++) {
  csvLines.push(`${stamps50k[i]},"Coffee, Shop ${i % 100}",${categories[i % categories.length]},${(10 + (i % 200)).toFixed(2)},regular purchase #${i}`);
}
const csvText = csvLines.join("\n");

await bench("5. Sources", "parseCSV (10,000 rows x 5 cols)", () => {
  return parseCSV(csvText).length;
});

// ============================================================================
// 6. Spec & Editor Suggest
// ============================================================================
const complexAppFm = {
  app: "Spending",
  inputs: {
    cat: categories,
    search: "text",
    window: ["this month", "last 30 days", "this year"],
  },
  panels: [
    { view: "number", title: "Total", source: "expenses", where: { category: "$cat", at: "$window" }, agg: "sum", field: "amount" },
    { view: "progress", title: "Budget", source: "expenses", where: { category: "$cat", at: "$window" }, agg: "sum", field: "amount", max: 2000 },
    { view: "bar", title: "By Month", source: "expenses", where: { category: "$cat" }, group: "at", per: "month", by: "category", agg: "sum", of: "amount" },
    { view: "table", title: "Entries", source: "expenses", where: { category: "$cat" }, compute: { total: "round(amount + tax, 2)" }, sort: "-at", columns: ["at", "merchant", "category", "total"] },
    { view: "form", title: "Add", save: "expenses", fields: fieldsDef },
  ],
};

await bench("6. Spec/Editor", "readSpec on composed app w/ choice inputs (x 50)", () => {
  let count = 0;
  for (let i = 0; i < 50; i++) {
    const r = readSpec(complexAppFm, { path: "Apps/Spending.md", now: NOW });
    count += r?.spec?.panels.length ?? 0;
  }
  return count;
});

const appNoteLines = [
  "---",
  "app: Spending",
  "inputs:",
  "  cat: [Food, Rent, Transit, Coffee]",
  "  search: text",
  "panels:",
  ...Array.from({ length: 20 }, (_, i) => [
    `  - view: table`,
    `    title: Panel ${i}`,
    `    source: expenses`,
    `    where:`,
    `      category: $cat`,
    `    sort: -at`,
  ]).flat(),
  "  - view: bar",
  "    so",
  "---",
  "",
];
const cursorLine = appNoteLines.length - 3;

const appNoteFmText = appNoteLines.slice(1, -2).join("\n");
await bench("6. Spec/Editor", "suggestionsAt (50 simulated editor keystrokes)", () => {
  let n = 0;
  for (let i = 0; i < 50; i++) {
    const res = suggestionsAt(appNoteLines, cursorLine, 6, () => parseYaml(appNoteFmText) as Record<string, unknown>);
    n += res?.suggestions.length ?? 0;
  }
  return n;
});

// ============================================================================
// 7. Reactivity, Lenses & Background
// ============================================================================
await bench("7. Reactivity", "DataLayer.touch + queueFlush (50 apps x 10 deps, 200 edits)", () => {
  const f = fakeHost(notes1k);
  const dl = new DataLayer(f.host);
  let fires = 0;
  for (let a = 0; a < 50; a++) {
    const deps = new Set<string>([
      fileDep(`Apps/App${a}.md`),
      fileDep(`Apps/App${a} data.md`),
      notesDep(`#project/p${a % 10}`),
      notesDep(`Notes/Sub${a}`),
      notesDep(`#work, Notes/Sub${a}`),
    ]);
    dl.subscribe(deps, () => { fires++; });
  }
  for (let q = 0; q < 10; q++) dl.notes(`#project/p${q}`);
  for (let e = 0; e < 200; e++) {
    dl.fileChanged(`Notes/Note ${e}.md`);
    f.flush();
  }
  return fires;
});

const lensNotes: Record<string, { fm?: Record<string, unknown>; tags?: string[]; raw?: string }> = { ...notes2k };
for (let l = 0; l < 10; l++) {
  lensNotes[`Components/Lens${l}.md`] = {
    fm: {
      component: `Lens${l}`,
      for: l % 2 === 0 ? "#work/alpha" : `Notes/Sub${l}`,
      panels: [{ view: "text", text: "hi" }],
    },
  };
}

await bench("7. Reactivity", "LensIndex.lensesFor (2k vault x 10 lenses x 50 edits)", () => {
  const f = fakeHost(lensNotes);
  const dl = new DataLayer(f.host);
  const lenses = new LensIndex(dl);
  let hits = 0;
  for (let i = 0; i < 50; i++) {
    dl.fileChanged(`Notes/N${i}.md`);
    hits += lenses.lensesFor(`Notes/N${i}.md`).length;
  }
  return hits;
});

const bgNotes: Record<string, { fm?: Record<string, unknown>; tags?: string[]; raw?: string }> = {};
for (let a = 0; a < 30; a++) {
  bgNotes[`Apps/App${a}.md`] = {
    fm: {
      app: `App${a}`,
      expect: [{ in: "items", every: "day", by: "09:00", say: `Log app ${a}` }],
      panels: [
        { view: "number", title: "Count", source: "items", agg: "count" },
        { view: "form", title: "Add", save: "items", shortcut: `log${a}`, fields: { note: "text", val: "number" } },
      ],
    },
  };
  bgNotes[`Apps/App${a} data.md`] = {
    fm: {
      items: Array.from({ length: 50 }, (_, j) => ({ at: yrStamps[j], note: `item ${j}`, val: j })),
    },
  };
}
const bgTest = fakeBackground(bgNotes);
await bgTest.bg.start();

await bench("7. Reactivity", "Background.tick() across 30 apps (x 5 ticks)", async () => {
  const tickable = bgTest.bg as unknown as { tick: () => Promise<void> };
  for (let i = 0; i < 5; i++) {
    await tickable.tick();
  }
  return bgTest.bg.asks.list().length;
}, { warmup: 1, iters: 5 });

// ============================================================================
// 8. Views & DOM Rendering
// ============================================================================
const viewById = new Map(VIEW_DEFS.map((d) => [d.id, d]));
const dummyCtx: PanelCtx = {
  now: NOW,
  width: () => 650,
  runActions: async () => {},
  toggleChecked: async () => {},
  clearChecked: async () => {},
  openNote: () => {},
  timer: () => ({ running: false, remainingMs: 0, elapsedMs: 0 }),
  startTimer: () => {},
  pauseTimer: () => {},
  resetTimer: () => {},
  select: () => {},
  selected: () => undefined,
  open: () => {},
  editRow: async () => {},
};

const barRows = Array.from({ length: 150 }, (_, i) => ({
  day: `2026-${String(1 + (Math.floor(i / 28) % 12)).padStart(2, "0")}-${String(1 + (i % 28)).padStart(2, "0")}`,
  a: 10 + (i % 50),
  b: 20 + ((i * 3) % 40),
  c: 5 + ((i * 7) % 30),
}));
const barPanel = { view: "bar", x: "day", y: ["a", "b", "c"], source: "expenses", select: "bar" } as unknown as Panel;

await bench("8. Views/DOM", "Bar chart mount + 3 resizes (150 bars x 3 series, selectable)", () => {
  const el = document.createElement("div");
  document.body.appendChild(el);
  const h = viewById.get("bar")!.mount(el, barPanel, dummyCtx, "p0");
  h.update(barRows);
  h.resize?.(700);
  h.resize?.(800);
  h.resize?.(600);
  const rects = el.querySelectorAll("rect").length;
  h.destroy?.();
  el.remove();
  return rects;
});

const sameDayRows = Array.from({ length: 500 }, (_, i) => ({
  at: `2026-11-18T${String(8 + (i % 12)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}-05:00`,
  merchant: `Merchant ${i % 50}`,
  category: categories[i % categories.length],
  amount: 5 + (i % 100),
}));
const tablePanel = {
  view: "table",
  source: "expenses",
  columns: ["at", "merchant", "category", "amount"],
  fieldInfo: { category: { choices: categories } },
} as unknown as Panel;

await bench("8. Views/DOM", "Ledger table mount + 5 updates (500 rows, same-day group)", () => {
  const el = document.createElement("div");
  document.body.appendChild(el);
  const h = viewById.get("table")!.mount(el, tablePanel, dummyCtx, "p1");
  for (let u = 0; u < 5; u++) h.update(sameDayRows);
  const rows = el.querySelectorAll("tbody tr").length;
  h.destroy?.();
  el.remove();
  return rows;
});

const calRows = Array.from({ length: 365 }, (_, i) => {
  const d = new Date(2026, 0, 1 + i);
  return {
    at: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`,
    val: (i * 13) % 100,
  };
});
const calPanel = { view: "calendar", group: "at", y: "val", agg: "sum", layout: "year", source: "expenses" } as unknown as Panel;

await bench("8. Views/DOM", "Calendar year heatmap mount + 4 resizes (365 days)", () => {
  const el = document.createElement("div");
  document.body.appendChild(el);
  const h = viewById.get("calendar")!.mount(el, calPanel, dummyCtx, "p2");
  h.update(calRows);
  h.resize?.(720);
  h.resize?.(580);
  h.resize?.(800);
  h.resize?.(650);
  const rects = el.querySelectorAll("rect").length;
  h.destroy?.();
  el.remove();
  return rects;
});

const scatterRows = Array.from({ length: 2_000 }, (_, i) => ({
  x: (i * 37) % 1000,
  y: (i * 53) % 500,
  name: `Point ${i}`,
}));
const scatterPanel = { view: "scatter", x: "x", y: "y", label: "name", source: "expenses" } as unknown as Panel;

await bench("8. Views/DOM", "Scatter plot mount + 4 resizes (2,000 dots)", () => {
  const el = document.createElement("div");
  document.body.appendChild(el);
  const h = viewById.get("scatter")!.mount(el, scatterPanel, dummyCtx, "p3");
  h.update(scatterRows);
  h.resize?.(750);
  h.resize?.(550);
  h.resize?.(700);
  h.resize?.(650);
  const dots = el.querySelectorAll("circle").length;
  h.destroy?.();
  el.remove();
  return dots;
});

const boardCols = ["Backlog", "Todo", "Doing", "Review", "Done"];
const boardRows = Array.from({ length: 200 }, (_, i) => ({
  title: `Task ${i}`,
  status: boardCols[i % boardCols.length],
  priority: (i % 5) + 1,
}));
const boardPanel = { view: "board", by: "status", columns: boardCols, item: "{title}", source: "tasks", edit: true } as unknown as Panel;

await bench("8. Views/DOM", "Board mount + 5 updates (200 cards x 5 cols)", () => {
  const el = document.createElement("div");
  document.body.appendChild(el);
  const h = viewById.get("board")!.mount(el, boardPanel, dummyCtx, "p4");
  for (let u = 0; u < 5; u++) h.update(boardRows);
  const cards = el.querySelectorAll(".gz-card").length;
  h.destroy?.();
  el.remove();
  return cards;
});

// ============================================================================
// 9. End-to-End AppController
// ============================================================================
await bench("9. E2E App", "AppController mount + 10 input changes (2k rows, 5 panels)", async () => {
  const appNotes = {
    "Apps/Spending.md": { fm: complexAppFm },
    "Apps/Spending data.md": { fm: { expenses: logged2k } },
  };
  const f = fakeHost(appNotes);
  const data = new DataLayer(f.host);
  const env: AppEnv = {
    data,
    frontmatter: (p) => f.files.get(p)?.fm,
    notes: { resolve: (l) => `${l}.md`, frontmatter: (p) => f.files.get(p)?.fm },
    isGranted: () => true,
    granted: () => [],
    grant: async () => {},
    storePath: (s) => `${s}.md`,
    writeFrontmatter: async () => {},
    updateFrontmatter: async () => true,
    appendLine: async () => {},
    createNote: async () => false,
    readBody: async () => "",
    setTaskDone: async () => false,
    notify: () => {},
    openNote: () => {},
    showSource: () => {},
    showSourceAt: () => {},
    sourceLines: async () => [],
    copy: () => {},
    now: () => NOW,
  };
  const root = document.createElement("div");
  document.body.appendChild(root);
  const ctrl = new AppController(root, "Apps/Spending.md", env);
  ctrl.load();
  for (let i = 0; i < 3; i++) await new Promise((r) => setTimeout(r, 0));
  const internal = ctrl as unknown as { setInput: (name: string, value: string) => void };
  for (let k = 0; k < 10; k++) {
    internal.setInput("cat", categories[k % categories.length]);
    for (let i = 0; i < 2; i++) await new Promise((r) => setTimeout(r, 0));
  }
  const panels = root.querySelectorAll(".gz-panel").length;
  ctrl.dispose();
  root.remove();
  return panels;
}, { warmup: 1, iters: 5 });

// ============================================================================
// Memory Probes (Retained heap & Cache Bounding)
// ============================================================================
{
  // Probe 1: DataLayer.http retention after 150 dynamic URLs (50 KB JSON each)
  const payload = JSON.stringify({ items: Array.from({ length: 400 }, (_, i) => ({ id: i, text: "x".repeat(80) })) });
  const fHttp = fakeHost({ "Apps/A.md": { fm: { app: "A" } } });
  const httpHost = {
    ...fHttp.host,
    fetch: async () => ({ status: 200, text: payload, contentType: "application/json" }),
  };
  const dlHttp = new DataLayer(httpHost);
  gcNow();
  const h0 = process.memoryUsage().heapUsed;
  for (let i = 0; i < 150; i++) {
    await dlHttp.fetch(`https://api.example.com/search?q=${i}`, undefined, 1, false, undefined, undefined, new Date(NOW.getTime() + i * 1000));
  }
  gcNow();
  const h1 = process.memoryUsage().heapUsed;
  memoryProbes.push({ name: "DataLayer.http retained (150 dynamic 50KB URLs)", valueKB: Math.max(0, (h1 - h0) / 1024), unit: "KB" });
  dlHttp.dispose();
}

{
  // Probe 2: 20x AppController mount/dispose retained heap
  const appNotes = {
    "Apps/Spending.md": { fm: complexAppFm },
    "Apps/Spending data.md": { fm: { expenses: logged2k } },
  };
  const f = fakeHost(appNotes);
  const data = new DataLayer(f.host);
  const env: AppEnv = {
    data,
    frontmatter: (p) => f.files.get(p)?.fm,
    notes: { resolve: (l) => `${l}.md`, frontmatter: (p) => f.files.get(p)?.fm },
    isGranted: () => true,
    granted: () => [],
    grant: async () => {},
    storePath: (s) => `${s}.md`,
    writeFrontmatter: async () => {},
    updateFrontmatter: async () => true,
    appendLine: async () => {},
    createNote: async () => false,
    readBody: async () => "",
    setTaskDone: async () => false,
    notify: () => {},
    openNote: () => {},
    showSource: () => {},
    showSourceAt: () => {},
    sourceLines: async () => [],
    copy: () => {},
    now: () => NOW,
  };
  gcNow();
  const h0 = process.memoryUsage().heapUsed;
  for (let c = 0; c < 20; c++) {
    const root = document.createElement("div");
    document.body.appendChild(root);
    const ctrl = new AppController(root, "Apps/Spending.md", env);
    ctrl.load();
    await new Promise((r) => setTimeout(r, 0));
    ctrl.dispose();
    root.remove();
  }
  gcNow();
  const h1 = process.memoryUsage().heapUsed;
  memoryProbes.push({ name: "AppController 20x mount/dispose retained delta", valueKB: Math.max(0, (h1 - h0) / 1024), unit: "KB" });
}

const fileBytes = (p: string): number => {
  try { return statSync(p).size; } catch { return 0; }
};

const snapshot: Snapshot = {
  timestamp: new Date().toISOString(),
  node: process.version,
  results,
  memory: memoryProbes,
  bundles: {
    mainBytes: fileBytes("main.js"),
    gizmodBytes: fileBytes("gizmod.mjs"),
  },
};

// CLI flags
const args = process.argv.slice(2);
const saveIdx = args.indexOf("--save");
const cmpIdx = args.indexOf("--compare");
if (saveIdx >= 0 && args[saveIdx + 1]) {
  writeFileSync(args[saveIdx + 1], JSON.stringify(snapshot, null, 2));
}

const out = (s: string) => process.stdout.write(`${s}\n`);
const totalMedian = results.reduce((a, r) => a + r.medianMs, 0);
const totalAlloc = results.reduce((a, r) => a + r.allocKB, 0);

if (cmpIdx >= 0 && args[cmpIdx + 1]) {
  const baseSnap = JSON.parse(readFileSync(args[cmpIdx + 1], "utf8")) as Snapshot;
  const baseByName = new Map(baseSnap.results.map((r) => [r.name, r]));
  const baseTotal = baseSnap.results.reduce((a, r) => a + r.medianMs, 0);
  const baseAlloc = baseSnap.results.reduce((a, r) => a + r.allocKB, 0);

  out(`\n=== GIZMO BENCHMARK COMPARISON (Node ${process.version}) ===`);
  out(
    "Category".padEnd(15) +
    "Benchmark".padEnd(56) +
    "Base".padStart(10) +
    "Now".padStart(10) +
    "Speedup".padStart(9) +
    "AllocΔ".padStart(10) +
    "  Eq",
  );
  out("-".repeat(114));
  let mismatches = 0;
  for (const r of results) {
    const b = baseByName.get(r.name);
    const speedup = b ? b.medianMs / Math.max(0.001, r.medianMs) : 1;
    const allocPct = b && b.allocKB > 0 ? ((r.allocKB - b.allocKB) / b.allocKB) * 100 : 0;
    const eq = !b ? "?" : b.digest === r.digest ? "OK" : "DIFF!";
    if (eq === "DIFF!") mismatches++;
    out(
      r.category.padEnd(15) +
      r.name.slice(0, 55).padEnd(56) +
      `${(b?.medianMs ?? 0).toFixed(2)}ms`.padStart(10) +
      `${r.medianMs.toFixed(2)}ms`.padStart(10) +
      `${speedup.toFixed(1)}x`.padStart(9) +
      `${allocPct >= 0 ? "+" : ""}${allocPct.toFixed(0)}%`.padStart(10) +
      `  ${eq}`,
    );
  }
  out("-".repeat(114));
  const totalSpeedup = baseTotal / Math.max(0.001, totalMedian);
  const totalAllocPct = ((totalAlloc - baseAlloc) / baseAlloc) * 100;
  out(
    "TOTAL".padEnd(15) +
    `${results.length} benchmarks`.padEnd(56) +
    `${baseTotal.toFixed(1)}ms`.padStart(10) +
    `${totalMedian.toFixed(1)}ms`.padStart(10) +
    `${totalSpeedup.toFixed(2)}x`.padStart(9) +
    `${totalAllocPct >= 0 ? "+" : ""}${totalAllocPct.toFixed(0)}%`.padStart(10) +
    `  ${mismatches === 0 ? "ALL OK" : `${mismatches} DIFF`}`,
  );
  out("\nMemory Probes:");
  const baseMem = new Map(baseSnap.memory.map((m) => [m.name, m.valueKB]));
  for (const m of memoryProbes) {
    const bm = baseMem.get(m.name);
    out(`  ${m.name.padEnd(52)} base=${bm !== undefined ? `${bm.toFixed(0)} KB` : "n/a"}  now=${m.valueKB.toFixed(0)} KB`);
  }
  out(`Bundles: main.js ${baseSnap.bundles.mainBytes} -> ${snapshot.bundles.mainBytes} B | gizmod.mjs ${baseSnap.bundles.gizmodBytes} -> ${snapshot.bundles.gizmodBytes} B`);
} else {
  out(`\n=== GIZMO BENCHMARK (Node ${process.version}, V8 heapLimit ${(v8.getHeapStatistics().heap_size_limit / 1048576).toFixed(0)} MB) ===`);
  out(
    "Category".padEnd(15) +
    "Benchmark".padEnd(56) +
    "Median".padStart(10) +
    "p95".padStart(10) +
    "Alloc".padStart(11) +
    "Retain".padStart(10),
  );
  out("-".repeat(112));
  for (const r of results) {
    out(
      r.category.padEnd(15) +
      r.name.slice(0, 55).padEnd(56) +
      `${r.medianMs.toFixed(2)}ms`.padStart(10) +
      `${r.p95Ms.toFixed(2)}ms`.padStart(10) +
      `${r.allocKB.toFixed(0)} KB`.padStart(11) +
      `${r.retainedKB.toFixed(0)} KB`.padStart(10),
    );
  }
  out("-".repeat(112));
  out(`TOTAL: ${totalMedian.toFixed(1)} ms | Total Alloc: ${(totalAlloc / 1024).toFixed(1)} MB`);
  out("\nMemory Probes:");
  for (const m of memoryProbes) out(`  ${m.name.padEnd(52)} ${m.valueKB.toFixed(0)} ${m.unit}`);
  out(`Bundles: main.js ${snapshot.bundles.mainBytes} B | gizmod.mjs ${snapshot.bundles.gizmodBytes} B`);
}
process.exit(0);
