/**
 * Save this tab as a note: what an app's open tab shows, written once into a plain Markdown note in
 * the app's folder, for someone who doesn't use Obsidian (a doctor, an accountant). The note is a
 * fixed record: no app line, no block and no key of Gizmo's, and it says the time it shows.
 *
 * Figures and charts are written as their panels drew them: a figure's lines, as the change and pace
 * are worked out only as they are drawn; a chart's sentence and table for screen readers. Rows are
 * written from the data each panel was given, as its view shows each value, so a cell being edited,
 * a ledger's day headings or rows behind "Show all" don't get in the way. Controls are left out.
 */
import type { TFile, Vault } from "obsidian";
import { getPath, rowsOf, type Row } from "./data.ts";
import { display, formatFor, formatWith, labelOf, mapped } from "./format.ts";
import { shownAsNow } from "./replay.ts";
import type { AppSpec, Panel } from "./spec.ts";
import { dayIn, toTime } from "./time.ts";
import { columnsOf as boardColumns, itemText } from "./views/board.ts";
import { ROW_CAP, emptyText, seriesNames } from "./views/common.ts";
import { columnsOf, ledgerBy, listItem } from "./views/rows.ts";

/** What an app's open tab shows, from AppController.openTab. */
export interface OpenTab {
  /** The app's name. */
  app: string;
  /** The open tab's name, when the app has two or more. */
  tab?: string;
  /** The time it shows; `past` when it is shown as it was (As of…). */
  at: Date;
  past: boolean;
  spec: AppSpec;
  /** The panels drawn on screen, in their order: each with what it was last given to draw, and its element. */
  panels: { p: Panel; data: unknown; el: HTMLElement }[];
}

const FIGURES = ["number", "progress", "countdown", "text"];
/** The lines under a figure, as its view draws them: label or caption, empty note, change, pace, meter, alert. */
const FIGURE_LINES = ".gz-label, .gz-compare, .gz-meter-pace-label, .gz-meter-legend, .gz-ans-status";
/** Characters that would make text into Markdown (a table cell, a link or embed, formatting, math, HTML), a tag, a highlight, a strike or a comment. */
const MARKUP = /[\\`*_[\]<>|$]|#(?=\S)|==|~~|%%/g;

/** Text as Markdown that reads as it was shown, on one line. */
function md(text: string): string {
  return text.replace(/\s*\n\s*/g, " ").replace(MARKUP, (m) => m.replace(/./g, "\\$&"));
}

/** What an element says on screen: its text less its buttons (a "Why?" link) and what only a screen reader hears. */
function said(el: Element | null): string {
  if (!el) return "";
  const parts: string[] = [];
  const walk = (node: Node) => {
    for (const child of node.childNodes) {
      if (child.nodeType === 3) parts.push(child.textContent ?? "");
      else if (child.nodeType === 1 && (child as Element).tagName !== "BUTTON" && !(child as Element).classList.contains("gz-sr-only")) walk(child);
    }
  };
  walk(el);
  return parts.join("").replace(/\s+/g, " ").trim();
}

/** A Markdown table, each cell's text kept as text. */
function table(head: string[], rows: string[][]): string {
  const line = (cells: string[]) => `| ${cells.map(md).join(" | ")} |`;
  return [line(head), `| ${head.map(() => "---").join(" | ")} |`, ...rows.map(line)].join("\n");
}

/** Rows past what a panel draws before "Show all" are counted, not written. */
const more = (count: number) => (count > ROW_CAP ? [`And ${count - ROW_CAP} more.`] : []);

/** A panel's rows as a table, cut where the panel's own list is, then how many more. */
function rowsTable(head: string[], rows: string[][]): string[] {
  return [table(head, rows.slice(0, ROW_CAP)), ...more(rows.length)];
}

/** A figure as its panel says it: its value with the unit (none for a meter, drawn under its number), then each line under it. */
function figure(el: HTMLElement): { value: string; lines: string[] } {
  const big = el.querySelector(".gz-big");
  const value = big ? [...big.children].map(said).filter(Boolean).join(" ") : said(el.querySelector(".gz-text"));
  const lines = [...el.querySelectorAll(FIGURE_LINES)].map((line) => (line.classList.contains("gz-meter-legend") ? [...line.children].map(said).join(" · ") : said(line)));
  return { value, lines: lines.filter(Boolean) };
}

/** A line or bar chart, a pie or a scatter: the sentence a screen reader says, and the table of points after it when there is one. */
function chart(el: HTMLElement): string[] {
  const root = el.querySelector("svg[aria-label]");
  if (!root) return [md(said(el.querySelector(".gz-empty")))];
  const points = el.querySelector(".gz-sr-only table");
  const head = [...(points?.querySelectorAll("thead th") ?? [])].map((th) => th.textContent ?? "");
  const rows = [...(points?.querySelectorAll("tbody tr") ?? [])].map((tr) => [...tr.children].map((td) => td.textContent ?? ""));
  return [md(root.getAttribute("aria-label") ?? ""), ...(head.length ? rowsTable(head, rows) : [])];
}

/** A cell as the table shows it; a `check` cell is its tick. */
function cell(p: Panel, column: string, row: Row, now: Date): string {
  const v = getPath(row, column);
  if (p.cells?.[column] === "check") return v === true || String(v).toLowerCase() === "true" ? "✓" : "";
  return display(p, column, v, now, "cell");
}

/**
 * A row's date in a ledger, which the panel draws under a day or week heading: with no heading
 * here, it says the date in the panel's format for it; with none, the date, and the time of day
 * when it has one.
 */
function ledgerDate(p: Panel, field: string, v: unknown, now: Date): string {
  if (formatFor(p, field) !== undefined) return display(p, field, v, now, "cell");
  return formatWith(v, typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) ? "date" : "datetime", now);
}

/** A table, its columns as the panel names them; a ledger's dates in full, in a column of their own when none shows them. */
function rowsOfTable(p: Panel, rows: Row[], now: Date): string[] {
  const shown = columnsOf(p, rows);
  const dated = ledgerBy(p, rows, shown)?.field;
  const columns = dated !== undefined && !shown.includes(dated) ? [dated, ...shown] : shown;
  return rowsTable(columns.map((c) => labelOf(p, c)), rows.map((r) => columns.map((c) => (c === dated ? ledgerDate(p, c, getPath(r, c), now) : cell(p, c, r, now)))));
}

/** A list, each item as the panel shows it; a ledger's after its date in full. */
function listOf(p: Panel, rows: Row[], now: Date): string[] {
  const dated = ledgerBy(p, rows)?.field;
  const item = (r: Row) => (dated === undefined ? listItem(p, r, now) : `${ledgerDate(p, dated, getPath(r, dated), now)} · ${listItem(p, r, now)}`);
  return [rows.slice(0, ROW_CAP).map((r) => `- ${md(item(r))}`).join("\n"), ...more(rows.length)];
}

/** A board, a row for each card: its column, then its text. */
function boardOf(p: Panel, rows: Row[], now: Date): string[] {
  const cards = boardColumns(p, rows).flatMap((c) => c.rows.map((r) => [mapped(p, p.group, c.value) ?? c.name, itemText(p, r, now)]));
  return rowsTable([labelOf(p, p.group!), "Item"], cards);
}

/** A calendar, a row for each day it has, in date order. */
function calendarOf(p: Panel, rows: Row[], now: Date): string[] {
  const y = seriesNames(p)[0] ?? "count";
  const day = (r: Row) => String(getPath(r, p.group));
  const days = [...rows].sort((a, b) => day(a).localeCompare(day(b)));
  return rowsTable(["Day", labelOf(p, y)], days.map((r) => [day(r), display(p, y, getPath(r, y), now)]));
}

/** A timeline, a row for each item with a start, in order of it; then how many have none. */
function timelineOf(p: Panel, rows: Row[], now: Date): string[] {
  const start = (r: Row) => toTime(getPath(r, p.start));
  const dated = rows.filter((r) => start(r) !== undefined).sort((a, b) => start(a)! - start(b)!);
  const fields = [p.start!, ...(p.end ? [p.end] : [])];
  const skipped = rows.length - dated.length;
  return [
    ...rowsTable([...fields.map((f) => labelOf(p, f)), "Item"], dated.map((r) => [...fields.map((f) => display(p, f, getPath(r, f), now, "cell")), itemText(p, r, now)])),
    ...(skipped ? [`${skipped} without a date.`] : []),
  ];
}

const ROWS: Record<string, (p: Panel, rows: Row[], now: Date) => string[]> = {
  table: rowsOfTable, list: listOf, board: boardOf, calendar: calendarOf, timeline: timelineOf,
};
const CHARTS = ["line", "bar", "pie", "scatter"];

/**
 * A section of the note for a panel that isn't a figure: its title, then its rows or chart, or what
 * it says when it has none. Undefined for a control (a button, form, timer, checklist, rows from a
 * file to check) and for alerts, which are every app's.
 */
function section(s: OpenTab["panels"][number], now: Date): string | undefined {
  const { p, el } = s;
  const rows = ROWS[p.view];
  if (!rows && !CHARTS.includes(p.view)) return undefined;
  const title = p.title ?? p.label;
  const data = rowsOf(s.data);
  const body = el.classList.contains("gz-error") ? ["Couldn't be read when this note was made."]
    : !rows ? chart(el)
    : data.length ? rows(p, data, now)
    : [md(emptyText(p, now, "Nothing here yet."))];
  return [...(title ? [`## ${md(title)}`] : []), ...body].join("\n\n");
}

/** A moment as the note says it: its day, then its time of day in the clock its rows' times are in. */
function momentText(at: Date): string {
  const day = at.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short", year: "numeric" });
  return `${day}, ${formatWith(at.getTime(), "time", at)}`;
}

/** The time the note shows; in the past, also which panels show as they were when it was made, since their notes keep no history. */
function asOf(tab: OpenTab, made: Date): string {
  const line = `As of ${momentText(tab.at)}.`;
  if (!tab.past) return line;
  const panels = tab.spec.panels.filter((ps) => tab.tab === undefined || ps.panel.tab === undefined || ps.panel.tab === tab.tab);
  const now = shownAsNow({ ...tab.spec, panels });
  return now.length ? `${line} Shown as they were on ${momentText(made)}, since their notes keep no history: ${md(now.join(", "))}.` : line;
}

/**
 * The note: the time it shows, then each panel in order; figures one after another are one list, a
 * meter on its number's line. The app and tab are in its name, which Obsidian shows as its title.
 */
export function tabMarkdown(tab: OpenTab, made: Date): string {
  const out = [asOf(tab, made)];
  const figures: string[] = [];
  const endFigures = () => { if (figures.length) out.push(figures.splice(0).join("\n")); };
  for (const s of tab.panels) {
    if (!FIGURES.includes(s.p.view)) {
      const block = section(s, tab.at);
      if (block === undefined) continue;
      endFigures();
      out.push(block);
      continue;
    }
    const { value, lines } = s.el.classList.contains("gz-error") ? { value: "couldn't be read", lines: [] } : figure(s.el);
    const shown = lines.map(md);
    if (!value && figures.length) {
      figures[figures.length - 1] += shown.map((l) => ` · ${l}`).join("");
      continue;
    }
    const head = s.p.title ? `**${md(s.p.title)}:**${value ? ` ${md(value)}` : ""}` : md(value);
    figures.push(`- ${[head, ...shown].filter(Boolean).join(" · ")}`);
  }
  endFigures();
  return `${out.join("\n\n")}\n`;
}

/** The note's name: `Vitals — For the appointment 2026-12-04`, or `Vitals 2026-12-04` for an app without tabs to pick; the day is the one it shows. */
export function tabNoteName(tab: Pick<OpenTab, "app" | "tab" | "at">): string {
  const day = dayIn(tab.at.getTime());
  return tab.tab === undefined ? `${tab.app} ${day}` : `${tab.app} — ${tab.tab.replace(/[\\/:*?"<>|#^[\]]/g, "-")} ${day}`;
}

/** Writes the tab into a new note in the app's folder, never over one: a name that is taken gets 2, 3… after it. Gives the note made. */
export function saveTabNote(vault: Pick<Vault, "getAbstractFileByPath" | "create">, appPath: string, tab: OpenTab, made: Date): Promise<TFile> {
  const at = `${appPath.slice(0, appPath.lastIndexOf("/") + 1)}${tabNoteName(tab)}`;
  let path = `${at}.md`;
  for (let n = 2; vault.getAbstractFileByPath(path); n++) path = `${at} ${n}.md`;
  return vault.create(path, tabMarkdown(tab, made));
}
