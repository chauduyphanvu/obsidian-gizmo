import { document } from "./support/dom.ts";
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { AppController } from "../src/app.ts";
import { formatWith } from "../src/format.ts";
import { pastEnv } from "../src/replay.ts";
import { saveTabNote, tabMarkdown, tabNoteName, type OpenTab } from "../src/tab-note.ts";
import { fakeEnv } from "./support/fakes.ts";
import { workspace } from "./support/plugin.ts";

// Save this tab as a note: what the open tab shows, written once as plain Markdown beside the app.

const { AppView } = await import("../src/view.ts");

const settle = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 10)); };
const click = (el: Element) => el.dispatchEvent(new window.Event("click", { bubbles: true, cancelable: true }));
const MADE = new Date(2026, 11, 4, 14, 5);
/** A moment as the note's first line says it: its day, then its time in the clock the rows' times are in. */
const momentText = (t: number) => `${new Date(t).toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short", year: "numeric" })}, ${formatWith(t, "time", MADE)}`;
const started: { dispose(): void }[] = [];
afterEach(() => { for (const s of started.splice(0)) s.dispose(); });

const APP = "Apps/Meds.md";
const DOSES = [
  { at: "2026-11-18T08:00", med: "A", note: "dizzy | tired" },
  { at: "2026-11-17T08:00", med: "B", note: "" },
];

function open(env: ConstructorParameters<typeof AppController>[2], path = APP) {
  const root = document.createElement("div");
  document.body.appendChild(root);
  const app = new AppController(root, path, env);
  started.push(app);
  app.load();
  return { root, app };
}

async function doctorTab(panels: Record<string, unknown>[], lists: Record<string, unknown> = {}) {
  const fm = { app: "Meds", tabs: { Today: [{ view: "number", title: "Doses today", source: "doses", agg: "count" }], "For the doctor": panels } };
  const t = fakeEnv({ [APP]: { fm }, "Apps/Meds data.md": { fm: { doses: DOSES, ...lists } } });
  const { root, app } = open(t.env);
  await settle();
  click(root.querySelectorAll("button.gz-tab")[1]);
  return { root, app, tab: app.openTab()! };
}

test("figures are lines as they show: the value in its format with its unit, then its label, change and meter", async () => {
  const { root, tab } = await doctorTab([
    { view: "number", title: "Spent", source: "spend", field: "amount", agg: "sum", format: "$0,0.00", where: { at: "this month" }, compare: "previous" },
    { view: "progress", source: "spend", field: "amount", agg: "sum", max: 2000, format: "$0,0", where: { at: "this month" } },
    { view: "number", title: "Weight", source: "weights", field: "w", agg: "last", unit: "kg", decimals: 1, label: "latest" },
    { view: "number", title: "Last dose of C", source: "doses", where: { med: "C" }, field: "med", agg: "last" },
    { view: "countdown", to: "2027-10-03", label: "Renewal" },
    { view: "text", title: "Next", text: "Plain words" },
  ], {
    spend: [{ at: "2026-11-03", amount: 1284.5 }, { at: "2026-10-03", amount: 1146.9 }],
    weights: [{ at: "2026-10-01", w: 80.2 }, { at: "2026-11-01", w: 79.4 }],
  });
  assert.equal(tab.tab, "For the doctor");
  const lines = tabMarkdown(tab, MADE).split("\n");
  // The headline with its change, and the meter drawn under it on the same line; Markdown's `$` is kept as text.
  assert.match(lines[2], /^- \*\*Spent:\*\* \\\$1,284\.50 · ↑ 12% more than Oct 1–18 · \\\$1,146\.90 · Even pace \\\$1,1\d\d · 64% of \\\$2,000 · \\\$716 left · \\\$60 a day for 12 days$/);
  // The empty one's note has a Why? link beside it, which is the app's, not the record's.
  assert.equal(root.querySelectorAll(".gz-why-link").length, 1);
  assert.deepEqual(lines.slice(3), [
    "- **Weight:** 79.4 kg · latest",
    "- **Last dose of C:** — · Nothing logged yet",
    "- 319 days · Renewal · Oct 3, 2027",
    "- **Next:** Plain words",
    "",
  ]);
});

test("a table keeps its column labels and formats, a | stays in its cell, an empty one says what the panel says, a long one stops where the panel does, and one that failed says so", async () => {
  const many = Array.from({ length: 205 }, (_, i) => ({ n: i, amount: i * 1.5 }));
  const { tab } = await doctorTab([
    { view: "table", title: "Doses", source: "doses", columns: ["at", "med", "note"], labels: { at: "When", med: "Medication" }, format: { at: "date" } },
    { view: "table", title: "Missed", source: "doses", where: { med: "C" }, empty: "No missed doses." },
    { view: "table", title: "Many", source: "many", columns: ["n", "amount"], format: { amount: "$0.00" } },
    { view: "table", title: "From the web", source: "https://api.example.com/fail" },
  ], { many });
  const note = tabMarkdown(tab, MADE);
  assert.ok(note.includes([
    "## Doses",
    "",
    "| When | Medication | note |",
    "| --- | --- | --- |",
    // In date order, it is a ledger, which says the day in a heading: here, in the row, in the panel's format for it.
    `| ${formatWith(DOSES[0].at, "date", MADE)} | A | dizzy \\| tired |`,
    `| ${formatWith(DOSES[1].at, "date", MADE)} | B |  |`,
    "",
    "## Missed",
    "",
    "No missed doses.",
    "",
    "## Many",
    "",
    "| n | amount |",
  ].join("\n")), note);
  assert.ok(note.includes("| 199 | \\$298.50 |\n\nAnd 5 more.\n"), note);
  assert.ok(!note.includes("| 200 |"));
  // A source that failed, with no copy to show, is said rather than left out.
  assert.ok(note.endsWith("## From the web\n\nCouldn't be read when this note was made.\n"), note);
});

test("a chart is its sentence for screen readers and the table of points it has; a pie, its sentence", async () => {
  const { root, tab } = await doctorTab([
    { view: "line", title: "Weight over time", source: "weights", x: "at", y: "w", unit: "kg" },
    { view: "pie", title: "By med", source: "doses", group: "med" },
  ], { weights: [{ at: "2026-10-01", w: 80.2 }, { at: "2026-11-01", w: 79.4 }] });
  const sentences = [...root.querySelectorAll("svg[aria-label]")].map((svg) => svg.getAttribute("aria-label"));
  assert.deepEqual(sentences, ["Weight over time: 2 entries from 80.2 kg on Oct 1 to 79.4 kg on Nov 1", "By med: A 50%, B 50%; total 2"]);
  assert.ok(tabMarkdown(tab, MADE).endsWith([
    "## Weight over time",
    "",
    sentences[0],
    "",
    "| at | w |",
    "| --- | --- |",
    "| Oct 1 | 80.2 kg |",
    "| Nov 1 | 79.4 kg |",
    "",
    "## By med",
    "",
    sentences[1],
    "",
  ].join("\n")));
});

test("calendars, boards, timelines and a list in date order are rows; buttons, forms, timers, checklists and alerts are left out", async () => {
  const { tab } = await doctorTab([
    { view: "button", label: "Took A", save: "doses", row: { med: "A" } },
    { view: "form", title: "Log a dose", save: "doses", fields: ["med"] },
    { view: "checklist", title: "Steps", items: ["wash"] },
    { view: "timer", title: "Brush", minutes: 2 },
    { view: "alerts", title: "Needs attention" },
    { view: "calendar", title: "Days", source: "doses", group: "at" },
    { view: "board", title: "By med", source: "doses", group: "med", item: "{note}" },
    { view: "timeline", title: "When", source: "doses", start: "at", item: "{med}" },
    { view: "list", title: "In order", source: "doses", sort: "at", item: "{med}" },
  ]);
  const note = tabMarkdown(tab, MADE);
  for (const control of ["Took A", "Log a dose", "Steps", "wash", "Brush", "Needs attention"]) assert.ok(!note.includes(control), control);
  assert.equal(note.slice(note.indexOf("## Days")), [
    "## Days",
    "",
    "| Day | count |",
    "| --- | --- |",
    "| 2026-11-17 | 1 |",
    "| 2026-11-18 | 1 |",
    "",
    "## By med",
    "",
    "| med | Item |",
    "| --- | --- |",
    "| A | dizzy \\| tired |",
    "| B |  |",
    "",
    "## When",
    "",
    "| at | Item |",
    "| --- | --- |",
    "| 2026-11-17T08:00 | B |",
    "| 2026-11-18T08:00 | A |",
    "",
    // A list in date order is drawn under day headings, so each item says its day and time here.
    "## In order",
    "",
    `- ${formatWith(DOSES[1].at, "datetime", MADE)} · B`,
    `- ${formatWith(DOSES[0].at, "datetime", MADE)} · A`,
    "",
  ].join("\n"));
});

test("it says the time it shows; as of a past time, what it showed then, and which panels show as they were when it was made", async () => {
  const fm = {
    app: "Weight",
    panels: [
      { view: "number", title: "Last", source: "weight", field: "kg", agg: "last" },
      { view: "list", title: "Notes", source: "notes", from: "Notes", item: "{name}" },
    ],
  };
  const t = fakeEnv({ "Apps/Weight.md": { fm }, "Notes/A.md": { fm: {} } });
  const store = t.env.store!("Apps/Weight data.md", "Apps/Weight.md");
  await store.add("weight", { kg: 80 });
  const then = t.f.host.now() + 1800_000;
  t.f.advance(3600_000);
  await store.add("weight", { kg: 79 });

  const now = open(t.env, "Apps/Weight.md");
  await settle();
  const live = now.app.openTab()!;
  assert.equal(live.tab, undefined);
  assert.equal(tabMarkdown(live, MADE), `As of ${momentText(t.env.now().getTime())}.\n\n- **Last:** 79\n\n## Notes\n\n- A\n`);

  const past = open(pastEnv(t.env, then), "Apps/Weight.md");
  await settle();
  assert.equal(tabMarkdown(past.app.openTab()!, MADE), [
    `As of ${momentText(then)}. Shown as they were on ${momentText(MADE.getTime())}, since their notes keep no history: Notes.`,
    "",
    "- **Last:** 80",
    "",
    "## Notes",
    "",
    "- A",
    "",
  ].join("\n"));
});

test("the note is named for the app, the tab when there are tabs to pick, and the day it shows; a name that is taken gets a number", async () => {
  const at = new Date(2026, 11, 4, 14, 5);
  assert.equal(tabNoteName({ app: "Vitals", tab: "For the appointment", at }), "Vitals — For the appointment 2026-12-04");
  assert.equal(tabNoteName({ app: "Vitals", at }), "Vitals 2026-12-04");
  // A tab's name can't break the file's name or a link to it.
  assert.equal(tabNoteName({ app: "Vitals", tab: "Me/you: #1 [old]", at }), "Vitals — Me-you- -1 -old- 2026-12-04");

  const tab: OpenTab = { app: "Vitals", tab: "Now", at, past: false, spec: { panels: [] } as unknown as OpenTab["spec"], panels: [] };
  const files = new Set(["Health/Vitals — Now 2026-12-04.md", "Health/Vitals — Now 2026-12-04 2.md"]);
  const made: [string, string][] = [];
  const vault = {
    getAbstractFileByPath: (path: string) => (files.has(path) ? {} : null),
    create: async (path: string, text: string) => {
      made.push([path, text]);
      return { path } as never;
    },
  };
  await saveTabNote(vault as never, "Health/Vitals.md", tab, at);
  await saveTabNote(vault as never, "Vitals.md", { ...tab, tab: undefined }, at);
  assert.deepEqual(made, [
    ["Health/Vitals — Now 2026-12-04 3.md", `As of ${momentText(at.getTime())}.\n`],
    ["Vitals 2026-12-04.md", `As of ${momentText(at.getTime())}.\n`],
  ]);
});

test("the tab's menu has Save this tab as a note…, now and as of a past time; ahead, where rows are what-ifs, it is off", () => {
  const w = workspace({});
  const view = new AppView({} as never, w.plugin);
  /** The menu's items, as their titles and whether each is off. */
  const items = () => {
    const made: { title: string; disabled: boolean }[] = [];
    const menu = {
      addItem(build: (item: unknown) => void) {
        const item = {
          title: "", disabled: false,
          setTitle(title: string) { this.title = title; return this; },
          setDisabled(disabled: boolean) { this.disabled = disabled; return this; },
          setIcon() { return this; }, setSection() { return this; }, setChecked() { return this; }, onClick() { return this; },
        };
        build(item);
        made.push({ title: item.title, disabled: item.disabled });
        return menu;
      },
    };
    view.onPaneMenu(menu as never, "more-options");
    return made.filter((i) => i.title === "Save this tab as a note…");
  };
  assert.deepEqual(items(), [{ title: "Save this tab as a note…", disabled: false }]);
  view.showAt(MADE.getTime());
  assert.deepEqual(items(), [{ title: "Save this tab as a note…", disabled: false }]);
  view.showAhead();
  assert.deepEqual(items(), [{ title: "Save this tab as a note…", disabled: true }]);
});
