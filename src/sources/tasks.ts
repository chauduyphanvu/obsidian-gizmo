import type { Row } from "../data.ts";
import { notesDep } from "../deps.ts";
import { DAY, stampParts, stepDate, type Per } from "../time.ts";
import type { SourceDef } from "./types.ts";

/** One checkbox line of a note. `line` counts from 0 at the top of the file. */
export interface Task {
  text: string;
  done: boolean;
  status: string;
  line: number;
  due: string | null;
  completed: string | null;
  scheduled: string | null;
  start: string | null;
  created: string | null;
  /** The rule the Tasks plugin writes after 🔁 (`every week`, `every 2 months when done`), or null. */
  repeats: string | null;
  tags: string[];
}

/**
 * A list item with a checkbox: indentation, a bullet (-, *, +) or number (1. or 1)), a space,
 * `[c]`, a space, the text. Groups: everything before the status character, the status, the text.
 */
const TASK = /^([ \t]*(?:[-*+]|\d+[.)])[ \t]+\[)(.)\][ \t](.*)$/u;
/** A code fence; a run of backticks followed by another backtick on its line is inline code instead. */
const FENCE = /^[ \t]*(`{3,}(?!.*`)|~{3,})/;
/** A date of the Tasks plugin: its emoji then the date, or the Dataview field that means the same. */
const tasksDate = (emoji: string, field: string) => new RegExp(`${emoji}\\uFE0F?\\s*(\\d{4}-\\d{2}-\\d{2})|${field}::\\s*(\\d{4}-\\d{2}-\\d{2})`, "u");
const DATES = {
  due: tasksDate("📅", "due"),
  completed: tasksDate("✅", "completion"),
  scheduled: tasksDate("⏳", "scheduled"),
  start: tasksDate("🛫", "start"),
  created: tasksDate("➕", "created"),
};
/** Any of the Tasks plugin's dates as it writes them, by its emoji, or its 🔁: such a line is in the Tasks plugin's format. */
const TASKS_FORMAT = /[📅✅⏳🛫➕]\uFE0F?\s*\d{4}-\d{2}-\d{2}|🔁/u;
/** The rule of a repeating task, as the Tasks plugin reads it after 🔁. */
const REPEAT = /🔁\uFE0F?[ \t]*([a-zA-Z0-9, !]+)/u;
/** The rules Gizmo can follow: `every week`, `every 3 days`, each with `when done` or without. */
const RULE = /^every (?:(day|week|month|year)|(\d+) (day|week|month|year)s)( when done)?$/i;
/** The dates a repeating task's next occurrence moves, in the order the Tasks plugin counts from: due, else scheduled, else start. */
const MOVED = ["📅", "⏳", "🛫"].map((emoji) => new RegExp(`(${emoji}\\uFE0F?[ \\t]*)(\\d{4}-\\d{2}-\\d{2})`, "u"));
/** What a next occurrence leaves out, as the Tasks plugin writes it: its done, created and cancelled dates, its id and the ids it waits on. */
const NOT_NEXT = /[ \t]*(?:[✅➕❌]\uFE0F?[ \t]*\d{4}-\d{2}-\d{2}|🆔\uFE0F?[ \t]*[A-Za-z0-9_-]+|⛔\uFE0F?[ \t]*[A-Za-z0-9_,-]+)/gu;
/** The done date, with the spaces before it. */
const DONE = /[ \t]*✅\uFE0F?[ \t]*(\d{4}-\d{2}-\d{2})/u;
/** The done date as a Dataview field, `[completion:: …]`, `(completion:: …)` or bare, with the spaces before it. */
const COMPLETION = /[ \t]*(?:\[completion::[ \t]*\d{4}-\d{2}-\d{2}[^\]]*\]|\(completion::[ \t]*\d{4}-\d{2}-\d{2}[^)]*\)|completion::[ \t]*\d{4}-\d{2}-\d{2}\S*)/u;
/** A block id at the end of a line, which the done date goes before, as the Tasks plugin writes it. */
const BLOCK_ID = /[ \t]+\^[A-Za-z0-9-]+[ \t]*$/;
const TAG = /(?:^|\s)#([\p{L}\p{N}_/-]+)/gu;

interface Found {
  line: number;
  /** Where the status character starts in the line. */
  at: number;
  status: string;
  text: string;
}

/** The task lines of a note's text; lines in its frontmatter or in a code block aren't tasks. */
function scan(lines: string[]): Found[] {
  const out: Found[] = [];
  let i = 0;
  if (lines[0]?.trimEnd() === "---") {
    const end = lines.findIndex((l, n) => n > 0 && l.trimEnd() === "---");
    if (end > 0) i = end + 1;
  }
  let fence: string | undefined;
  for (; i < lines.length; i++) {
    const raw = lines[i];
    const l = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    let first = 0;
    while (first < l.length && (l.charCodeAt(first) === 32 || l.charCodeAt(first) === 9)) first++;
    const fc = l.charCodeAt(first);
    if (fc === 96 || fc === 126) { // '`' or '~'
      const f = l.match(FENCE);
      if (fence) {
        if (f && f[1][0] === fence[0] && f[1].length >= fence.length && l.trim() === f[1]) fence = undefined;
        continue;
      }
      if (f) {
        fence = f[1];
        continue;
      }
    } else if (fence) {
      continue;
    }
    if (!l.includes("[")) continue;
    const m = l.match(TASK);
    if (m) out.push({ line: i, at: m[1].length, status: m[2], text: m[3].trimEnd() });
  }
  return out;
}

/** Every task in a note's text, nested ones included. */
export function parseTasks(text: string): Task[] {
  const found = scan(text.split("\n"));
  const out = new Array<Task>(found.length);
  for (let i = 0; i < found.length; i++) {
    const { line, status, text: t } = found[i];
    const date = (re: RegExp) => {
      const m = t.match(re);
      return m ? m[1] ?? m[2] : null;
    };
    const tags: string[] = [];
    if (t.includes("#")) {
      for (const m of t.matchAll(TAG)) {
        if (!/^\d+$/.test(m[1])) tags.push(`#${m[1]}`);
      }
    }
    out[i] = {
      text: t, done: status === "x" || status === "X", status, line,
      due: date(DATES.due), completed: date(DATES.completed), scheduled: date(DATES.scheduled), start: date(DATES.start), created: date(DATES.created),
      repeats: repeatsOf(t), tags,
    };
  }
  return out;
}

/** A task's text without its done date, in either form: what it read before it was ticked. */
const undone = (text: string) => text.replace(DONE, "").replace(COMPLETION, "");
const hasDone = (text: string) => DONE.test(text) || COMPLETION.test(text);
const isDone = (status: string) => status === "x" || status === "X";

/** Why Gizmo doesn't tick a task whose rule to repeat it can't follow. */
export const CANT_REPEAT = "This task repeats in a way Gizmo can't follow: tick it in its note, where the Tasks plugin makes the next one.";

/** The rule a task's text has after 🔁, as typed; null when it has none. */
function repeatsOf(text: string): string | null {
  if (!text.includes("🔁")) return null;
  return REPEAT.exec(text)?.[1].trim() || null;
}

/** How a repeating task moves on: n days, weeks, months or years, from its own date or from the day it was done. */
interface Rule {
  per: Per;
  n: number;
  whenDone: boolean;
}

/** The rule a task's `repeats` says, when Gizmo can follow it. */
function ruleOf(repeats: string): Rule | undefined {
  const m = RULE.exec(repeats.replace(/\s+/g, " "));
  const n = m && (m[2] === undefined ? 1 : Number(m[2]));
  return m && n ? { per: (m[1] ?? m[3]).toLowerCase() as Per, n, whenDone: m[4] !== undefined } : undefined;
}

/** Whole days from one date (`YYYY-MM-DD`) to another. */
const daysFrom = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / DAY);

/**
 * A repeating task's text for its next occurrence, as the Tasks plugin writes it: the first of its
 * due, scheduled and start dates moves by the rule (from `doneOn` with `when done`), its other dates
 * keep their days from that one, and what NOT_NEXT names and a block id are left out.
 */
function nextText(text: string, rule: Rule, doneOn: string): string {
  const next = text.replace(BLOCK_ID, "").replace(COMPLETION, "").replace(NOT_NEXT, "");
  const dates = MOVED.map((re) => re.exec(next)?.[2]);
  const from = dates.find((d) => d !== undefined);
  if (from === undefined) return next;
  const to = stepDate(rule.whenDone ? doneOn : from, rule.per, rule.n);
  return MOVED.reduce((t, re, i) => {
    const date = dates[i];
    return date === undefined ? t : t.replace(re, (_, mark: string) => mark + stepDate(to, "day", daysFrom(from, date)));
  }, next);
}

/** The line a repeating task's next occurrence takes, above the task's line `l` (without its \r): the same indent and bullet, open. */
function nextLine(l: string, task: Found, rule: Rule, doneOn: string): string {
  const after = task.at + task.status.length;
  return `${l.slice(0, task.at)} ${l.slice(after, after + 2)}${nextText(undone(task.text), rule, doneOn)}`;
}

/** A task's line ticked or unticked, with its done date as tickLine says. */
function setDone(l: string, task: Found, text: string, done: boolean, doneOn: string): string {
  const cr = l.endsWith("\r") ? "\r" : "";
  // After the status: `] `, the text, the spaces after it.
  let rest = l.slice(task.at + task.status.length, l.length - cr.length);
  if (done && COMPLETION.test(text) && !COMPLETION.test(task.text)) rest = `${rest.slice(0, 2)}${text}${rest.slice(2 + task.text.length)}`;
  let ticked = `${l.slice(0, task.at)}${done ? "x" : " "}${rest}`;
  if (!done) ticked = ticked.replace(COMPLETION, "");
  if (TASKS_FORMAT.test(task.text) || TASKS_FORMAT.test(text)) {
    ticked = ticked.replace(DONE, "");
    if (done) {
      const end = BLOCK_ID.exec(ticked)?.index ?? ticked.length;
      ticked = `${ticked.slice(0, end).trimEnd()} ✅ ${doneOn}${ticked.slice(end)}`;
    }
  }
  return ticked + cr;
}

/**
 * Undo of a tick that added a repeating task's next occurrence: the ticked task (one line under
 * `line`, where the added line pushed it, else on it, else the only ticked one that reads the same)
 * unticked, and the line above it taken away while it still reads as the tick wrote it. Undefined
 * when there is no such pair.
 */
function untickRepeat(lines: string[], same: Found[], line: number, text: string): string | undefined {
  const ticked = same.filter((t) => isDone(t.status) && DONE.test(t.text));
  const task = ticked.find((t) => t.line === line + 1) ?? ticked.find((t) => t.line === line) ?? (ticked.length === 1 ? ticked[0] : undefined);
  const repeats = task && task.line > 0 ? repeatsOf(task.text) : null;
  const rule = repeats === null ? undefined : ruleOf(repeats);
  if (!task || !rule) return undefined;
  const bare = (l: string) => (l.endsWith("\r") ? l.slice(0, -1) : l);
  if (bare(lines[task.line - 1]) !== nextLine(bare(lines[task.line]), task, rule, DONE.exec(task.text)![1])) return undefined;
  const out = [...lines];
  out[task.line] = setDone(lines[task.line], task, text, false, "");
  out.splice(task.line - 1, 1);
  return out.join("\n");
}

/**
 * The note's text with one task ticked (status `x`) or unticked (a space): the task on `line` if
 * it still reads `text`, else the only other task that does (lines move when text is added above),
 * a done date on either aside. A line with a date or a 🔁 of the Tasks plugin gets its done date as
 * the Tasks plugin writes it: ticking adds ` ✅` and the date `text` holds, so Undo of an untick puts
 * back the date it took, else today's as `now` reads it; unticking takes the done date away. On any
 * other line only the status character changes. Unticking also takes away a done date in Dataview's
 * form, which ticking never writes, and Undo of that untick puts it back as `text` holds it.
 *
 * Ticking a repeating task (with no done date in `text`) also adds its next occurrence on the line
 * above, as the Tasks plugin does; one whose rule Gizmo can't follow is refused. With `repeat` false,
 * as when Undo ticks again what was unticked, it is only ticked. Unticking with the
 * text from before a tick, as its Undo does, also takes away the line that tick added (see
 * untickRepeat); unticking a row as shown, with its done date, leaves the next one, as the Tasks plugin does.
 * Undefined, meaning write nothing, when no task or more than one other task reads `text`.
 */
export function tickLine(fileText: string, line: number, text: string, done: boolean, now = new Date(), repeat = true): string | { refused: string } | undefined {
  const lines = fileText.split("\n");
  const same = scan(lines).filter((t) => undone(t.text) === undone(text));
  const undid = !done && !hasDone(text) ? untickRepeat(lines, same, line, text) : undefined;
  if (undid !== undefined) return undid;
  const task = same.find((t) => t.line === line) ?? (same.length === 1 ? same[0] : undefined);
  if (!task) return undefined;
  if (done ? isDone(task.status) : task.status === " ") return fileText;
  const repeats = repeat && done && !hasDone(text) ? repeatsOf(task.text) : null;
  const rule = repeats === null ? undefined : ruleOf(repeats);
  if (repeats !== null && !rule) return { refused: CANT_REPEAT };
  const l = lines[task.line];
  const doneOn = DONE.exec(text)?.[1] ?? stampParts(now).date;
  lines[task.line] = setDone(l, task, text, done, doneOn);
  if (rule) lines.splice(task.line, 0, nextLine(l.endsWith("\r") ? l.slice(0, -1) : l, task, rule, doneOn) + (l.endsWith("\r") ? "\r" : ""));
  return lines.join("\n");
}

/** `source: tasks`: one row per checkbox line in the notes of the `from` scopes. */
export const tasks: SourceDef = {
  id: "tasks",
  matches: (source) => source === "tasks",
  validate: (p) => (p.from ? [] : ['source "tasks" needs "from" (a #tag or folder)']),
  permissions: (p) => (p.from ? [[`read:${p.from}`, "from"]] : []),
  // Any change to a note in scope is heard under this key, a change to its text alone included.
  deps: (p) => [notesDep(p.from ?? "")],
  async load(p, _files, layer) {
    const notes = layer.notes(p.from ?? "");
    // A note deleted while this loads has no tasks; its deletion reloads the panel anyway.
    const found = await Promise.all(notes.map((n) => layer.parseNote(String(n.path), parseTasks).catch(() => [] as Task[])));
    return notes.flatMap((n, i): Row[] => found[i].map((t) => ({
      text: t.text, done: t.done, status: t.status, path: n.path, name: n.name, line: t.line,
      due: t.due, completed: t.completed, scheduled: t.scheduled, start: t.start, created: t.created, repeats: t.repeats, tags: [...t.tags],
    })));
  },
};
