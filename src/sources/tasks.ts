import type { Row } from "../data.ts";
import { notesDep } from "../deps.ts";
import { stampParts } from "../time.ts";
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
/** Any of the Tasks plugin's dates as it writes them, by its emoji: such a line is in the Tasks plugin's format. */
const TASKS_FORMAT = /[📅✅⏳🛫➕]\uFE0F?\s*\d{4}-\d{2}-\d{2}/u;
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
      due: date(DATES.due), completed: date(DATES.completed), scheduled: date(DATES.scheduled), start: date(DATES.start), created: date(DATES.created), tags,
    };
  }
  return out;
}

/** A task's text without its done date, in either form: what it read before it was ticked. */
const undone = (text: string) => text.replace(DONE, "").replace(COMPLETION, "");

/**
 * The note's text with one task ticked (status `x`) or unticked (a space): the task on `line` if
 * it still reads `text`, else the only other task that does (lines move when text is added above),
 * a done date on either aside. A line with a date of the Tasks plugin gets its done date as the
 * Tasks plugin writes it: ticking adds ` ✅` and the date `text` holds, so Undo of an untick puts
 * back the date it took, else today's as `now` reads it; unticking takes the done date away. On any
 * other line only the status character changes. Unticking also takes away a done date in Dataview's
 * form, which ticking never writes, and Undo of that untick puts it back as `text` holds it.
 * Undefined, meaning write nothing, when no task or more than one other task reads `text`.
 */
export function tickLine(fileText: string, line: number, text: string, done: boolean, now = new Date()): string | undefined {
  const lines = fileText.split("\n");
  const same = scan(lines).filter((t) => undone(t.text) === undone(text));
  const task = same.find((t) => t.line === line) ?? (same.length === 1 ? same[0] : undefined);
  if (!task) return undefined;
  if (done ? task.status === "x" || task.status === "X" : task.status === " ") return fileText;
  const l = lines[task.line];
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
      ticked = `${ticked.slice(0, end).trimEnd()} ✅ ${DONE.exec(text)?.[1] ?? stampParts(now).date}${ticked.slice(end)}`;
    }
  }
  lines[task.line] = ticked + cr;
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
      due: t.due, completed: t.completed, scheduled: t.scheduled, start: t.start, created: t.created, tags: [...t.tags],
    })));
  },
};
