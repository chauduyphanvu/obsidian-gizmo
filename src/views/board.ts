import { textOf } from "../text.ts";
import { compilePath, fillWith, rowsOf, type Row } from "../data.ts";
import { display, formatErrors, mapped } from "../format.ts";
import { NONE } from "../group.ts";
import type { Panel } from "../spec.ts";
import { conflictChip, emptyText, heading, noteLink, rove, roving, rowKey, rowNote, selectable, type Step, UP_DOWN, whyEmpty } from "./common.ts";
import { DATA_KEYS } from "../keys.ts";
import { editErrors } from "../edit.ts";
import type { PanelHandle, ViewDef } from "./registry.ts";

/** A card's (or timeline row's) text: the `item` template, else the row's name, title, or first text value; each shown as the panel's `values` and `format` say. */
export function itemText(p: Panel, row: Row, now: Date): string {
  if (p.item) return fillWith(p.item, row, (path, v) => display(p, path, v, now, "text"));
  const field = ["name", "title"].find((f) => row[f] !== undefined && row[f] !== null)
    ?? Object.keys(row).find((k) => typeof row[k] === "string" && row[k] !== "");
  return field === undefined ? "" : display(p, field, row[field], now, "text");
}

/** Choices that read as the end of a flow; a board's last choice among them is its done column. */
const DONE = ["done", "complete", "completed", "finished"];

interface Column {
  name: string;
  /** What a card dropped here gets as its group field. */
  value: unknown;
  rows: Row[];
  /** The group field's last choice, when it reads as done: its cards' names are muted. */
  done?: boolean;
}

/**
 * The board's columns: the schema's choices for the group field, in order, then other values as
 * they first appear, then "(none)" for rows without one (only when there are some).
 */
export function columnsOf(p: Panel, rows: Row[], known: readonly unknown[] = []): Column[] {
  const columns: Column[] = [];
  const byName = new Map<string, Column>();
  const column = (value: unknown): Column => {
    const name = String(value);
    let c = byName.get(name);
    if (!c) {
      c = { name, value, rows: [] };
      byName.set(name, c);
      columns.push(c);
    }
    return c;
  };
  const choices = p.schema?.[p.group!];
  if (Array.isArray(choices)) {
    choices.forEach(column);
    const last = choices.at(-1);
    if (last !== undefined && DONE.includes(String(last).toLowerCase())) column(last).done = true;
  }
  const declared = columns.length;
  // Columns a board drew before keep their places; one with no card left still goes.
  known.forEach(column);
  const none: Row[] = [];
  const getGroup = compilePath(p.group);
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const v = getGroup(row);
    if (v === undefined || v === null || v === "") none.push(row);
    else column(v).rows.push(row);
  }
  const shown = columns.filter((c, i) => i < declared || c.rows.length);
  return none.length ? [...shown, { name: NONE, value: null, rows: none }] : shown;
}

/** What a column is called: the panel's `values` for its group value, else the value. */
function columnTitle(p: Panel, c: Column): string {
  return mapped(p, p.group, c.value) ?? c.name;
}

/** A card's text as its name and, after the first " · ", what goes under it. */
function splitItem(text: string): [name: string, rest?: string] {
  const i = text.indexOf(" · ");
  return i > 0 ? [text.slice(0, i), text.slice(i + 3)] : [text];
}

/**
 * The arrow keys among a board's cards: up and down in reading order, column after column (as the
 * columns stack on a narrow screen); left and right to the card at the same place in the next column
 * that has cards, or its last.
 */
const cardKeys: Step = (from, key, cards) => {
  if (key === "ArrowUp" || key === "ArrowDown") return UP_DOWN(from, key, cards);
  if (key !== "ArrowLeft" && key !== "ArrowRight") return undefined;
  const columnOf = (card: Element) => card.closest(".gz-board-col");
  const columns = [...new Set(cards.map(columnOf))];
  const here = columnOf(from);
  const next = columns[columns.indexOf(here) + (key === "ArrowLeft" ? -1 : 1)];
  if (!next) return from;
  const place = cards.filter((c) => columnOf(c) === here).indexOf(from);
  const there = cards.filter((c) => columnOf(c) === next);
  return there[Math.min(place, there.length - 1)];
};

/** The card that holds the focus, itself or in its controls, found again after the board is drawn afresh. */
function focusedKey(el: HTMLElement): { key: string; onCard: boolean } | undefined {
  const active = el.ownerDocument.activeElement;
  const key = active?.closest?.(".gz-board-card")?.getAttribute("data-key");
  return key == null ? undefined : { key, onCard: active!.classList.contains("gz-board-card") };
}

export const board: ViewDef = {
  id: "board",
  keys: [...DATA_KEYS, "group", "item", "label", "format", "values", "select", "detail", "empty"],
  span: 4,
  needsSource: true,
  // The board groups the raw rows itself, so cards keep what a write needs to find their note.
  pipeline: { group: undefined },
  validate: (p) => [...(p.group ? editErrors(p, [p.group]) : ["board needs group (the field its columns come from)"]), ...formatErrors(p)],
  examples: [
    { panel: { view: "board", source: "notes", from: "Projects", group: "status" } },
    { panel: { view: "board", source: "chores", group: "room", item: "{task}", select: "chore" } },
    { panel: { view: "board", source: "notes", from: "Projects", group: "status", item: "{name} · {due}", format: { due: "relative" }, values: { status: { doing: "In progress" } } } },
    { panel: { view: "board", source: "notes", from: "Projects", group: "status", format: "dollars" }, errors: ['format "dollars" isn\'t a number pattern or one of date, time, datetime, relative, until, duration, bytes'] },
    { panel: { view: "board", source: "notes", from: "Projects" }, errors: ["board needs group (the field its columns come from)"] },
    { panel: { view: "board", source: "https://api.example.com/tasks", group: "status" }, errors: ["edit works on notes and saved lists"] },
    { panel: { view: "board", source: "notes", from: "Projects", group: "tags" }, errors: ['edit: "tags" comes from the note\'s file, not its properties'] },
    { panel: { view: "board", source: "notes", from: "Projects", group: "status", per: "week" }, errors: ['"per" doesn\'t apply to board'] },
  ],
  mount(el, p, ctx): PanelHandle {
    // Cards are raw rows, so selecting tells them apart by note or place in the list, not by group.
    const own: Panel = { ...p, group: undefined };
    // Each group value in the order the board first drew it, so a moved card's column doesn't jump.
    const known: unknown[] = [];
    interface DrawnCard {
      row: Row;
      key: unknown;
      text: string;
      note: string | undefined;
      el: HTMLElement;
      titleEl: HTMLElement;
      nameEl: HTMLElement;
      repick: (r: Row) => void;
      updateMeta?: (r: Row, text: string) => void;
    }
    interface DrawnBoard {
      readOnly: boolean;
      columns: { name: string; done: boolean; cards: DrawnCard[] }[];
    }
    let drawnBoard: DrawnBoard | undefined;
    const tryPatch = (columns: Column[]): boolean => {
      if (!drawnBoard || drawnBoard.readOnly !== !!ctx.readOnly || drawnBoard.columns.length !== columns.length) return false;
      for (let ci = 0; ci < columns.length; ci++) {
        const col = columns[ci], prev = drawnBoard.columns[ci];
        if (col.name !== prev.name || !!col.done !== prev.done || col.rows.length !== prev.cards.length) return false;
        for (let ri = 0; ri < col.rows.length; ri++) {
          const r = col.rows[ri], dc = prev.cards[ri];
          const k = rowKey(r);
          const sameIdentity = k !== undefined ? k === dc.key : r === dc.row;
          if (!sameIdentity) return false;
        }
      }
      for (let ci = 0; ci < columns.length; ci++) {
        const col = columns[ci], prev = drawnBoard.columns[ci];
        for (let ri = 0; ri < col.rows.length; ri++) {
          const r = col.rows[ri], dc = prev.cards[ri];
          const text = itemText(p, r, ctx.now);
          const note = rowNote(p, r);
          if (text !== dc.text || note !== dc.note) {
            dc.titleEl.empty();
            const [name, rest] = splitItem(text);
            dc.nameEl = dc.titleEl.createDiv({ cls: "gz-card-name" });
            if (note) noteLink(dc.nameEl, name, note, ctx);
            else dc.nameEl.setText(name);
            if (rest !== undefined) {
              dc.titleEl.createSpan({ cls: "gz-card-sep", text: " · ", attr: { "aria-hidden": "true" } });
              if (rest) dc.titleEl.createDiv({ cls: "gz-card-meta", text: rest });
            }
            dc.text = text;
            dc.note = note;
          }
          dc.el.classList.toggle("gz-arrived", ctx.arrived?.(r) ?? false);
          if (!ctx.readOnly) {
            conflictChip(dc.el, r, p.group!, (value) => ctx.editRow(r, p.group!, value));
            dc.updateMeta?.(r, text);
          }
          dc.row = r;
          dc.repick(r);
        }
      }
      return true;
    };
    const draw = (rows: Row[]) => {
      const columns = columnsOf(p, rows, known);
      for (const c of columns) if (c.value !== null && !known.some((k) => String(k) === c.name)) known.push(c.value);
      if (columns.length > 0 && tryPatch(columns)) return;
      drawnBoard = undefined;
      const refocus = focusedKey(el);
      const scrolled = el.querySelector<HTMLElement>(".gz-board")?.scrollLeft;
      el.empty();
      heading(el, p, p.label);
      if (columns.length === 0) {
        whyEmpty(el, p, ctx, el.createDiv({ cls: "gz-empty", text: emptyText(p, ctx.now, "Nothing here yet.") }));
        return;
      }
      const root = el.createDiv({ cls: "gz-board" });
      roving(root, cardKeys);
      let dragging: { row: Row; from: Column; card: HTMLElement } | undefined;
      /** The write is the panel's; the card is dimmed until it is done, and the data reload that follows redraws the board. */
      const move = async (card: HTMLElement, row: Row, to: Column) => {
        card.classList.add("gz-busy");
        try {
          await ctx.editRow(row, p.group!, to.value);
        } finally {
          card.classList.remove("gz-busy");
        }
      };
      interface CardMeta {
        row: Row;
        column: Column;
        colIndex: number;
        text: string;
        others: Column[];
        card: HTMLElement;
      }
      const cardMeta = new WeakMap<Element, CardMeta>();
      if (!ctx.readOnly) {
        root.addEventListener("dragstart", (e) => {
          const card = (e.target as Element | null)?.closest?.(".gz-board-card") as HTMLElement | null;
          const meta = card ? cardMeta.get(card) : undefined;
          if (!card || !meta) return;
          dragging = { row: meta.row, from: meta.column, card };
          card.classList.add("gz-dragging");
          // Firefox starts no drag without some data.
          e.dataTransfer?.setData("text/plain", meta.text);
        });
        root.addEventListener("dragend", (e) => {
          const card = (e.target as Element | null)?.closest?.(".gz-board-card") as HTMLElement | null;
          dragging = undefined;
          card?.classList.remove("gz-dragging");
          for (const c of root.querySelectorAll(".gz-over")) c.classList.remove("gz-over");
        });
        root.addEventListener("change", (e) => {
          const target = e.target as HTMLSelectElement | null;
          if (!target?.classList?.contains("gz-move")) return;
          const card = target.closest<HTMLElement>(".gz-board-card");
          const meta = card ? cardMeta.get(card) : undefined;
          if (!card || !meta) return;
          const picked = target.value;
          target.options[0].selected = true;
          if (picked !== "") void move(card, meta.row, meta.others[Number(picked)]);
        });
        // ⇧← and ⇧→ on the card move it to the column beside; at the end, nothing.
        root.addEventListener("keydown", (e) => {
          if (!e.shiftKey || e.altKey || e.ctrlKey || e.metaKey || (e.key !== "ArrowLeft" && e.key !== "ArrowRight")) return;
          const meta = e.target ? cardMeta.get(e.target as Element) : undefined;
          if (!meta) return;
          e.preventDefault();
          const to = columns[meta.colIndex + (e.key === "ArrowLeft" ? -1 : 1)];
          if (to) void move(meta.card, meta.row, to);
        });
      }
      const titles = columns.map((c) => columnTitle(p, c));
      let toFocus: HTMLElement | undefined;
      const drawnCols: DrawnBoard["columns"] = [];
      for (let colIndex = 0; colIndex < columns.length; colIndex++) {
        const column = columns[colIndex];
        const colTitle = titles[colIndex];
        const drawnCards: DrawnCard[] = [];
        drawnCols.push({ name: column.name, done: !!column.done, cards: drawnCards });
        const col = root.createDiv({ cls: column.done ? "gz-board-col gz-board-done" : "gz-board-col", attr: { role: "group", "aria-label": colTitle } });
        const head = col.createDiv({ cls: "gz-board-head" });
        head.createSpan({ cls: "gz-board-name", text: colTitle });
        head.createSpan({ cls: "gz-board-count", text: String(column.rows.length) });
        const cards = col.createDiv({ cls: "gz-board-cards" });
        if (column.rows.length === 0) cards.createDiv({ cls: "gz-empty", text: "Nothing here" });
        const accepts = () => dragging !== undefined && dragging.from !== column;
        col.addEventListener("dragover", (e) => {
          if (!accepts()) return;
          e.preventDefault();
          col.classList.add("gz-over");
        });
        col.addEventListener("dragleave", (e) => {
          if (!col.contains(e.relatedTarget as Node | null)) col.classList.remove("gz-over");
        });
        col.addEventListener("drop", (e) => {
          col.classList.remove("gz-over");
          if (!accepts()) return;
          e.preventDefault();
          const { card, row } = dragging!;
          dragging = undefined;
          void move(card, row, column);
        });
        const others: Column[] = [];
        const otherTitles: string[] = [];
        for (let j = 0; j < columns.length; j++) {
          if (j === colIndex) continue;
          others.push(columns[j]);
          otherTitles.push(titles[j]);
        }
        for (let ri = 0; ri < column.rows.length; ri++) {
          const row = column.rows[ri];
          const text = itemText(p, row, ctx.now);
          const key = rowKey(row);
          const card = cards.createDiv({ cls: ctx.arrived?.(row) ? "gz-board-card gz-arrived" : "gz-board-card" });
          const keyStr = key !== undefined ? textOf(key) : undefined;
          if (keyStr !== undefined) card.setAttribute("data-key", keyStr);
          const title = card.createDiv({ cls: "gz-board-text" });
          const [name, rest] = splitItem(text);
          const nameEl = title.createDiv({ cls: "gz-card-name" });
          const note = rowNote(p, row);
          if (note) noteLink(nameEl, name, note, ctx);
          else nameEl.setText(name);
          if (rest !== undefined) {
            // Hidden, so the card's text still reads as the item says.
            title.createSpan({ cls: "gz-card-sep", text: " · ", attr: { "aria-hidden": "true" } });
            if (rest) title.createDiv({ cls: "gz-card-meta", text: rest });
          }
          // A moved card comes back as a new row; a selection of it takes the new values.
          const repick = selectable(card, own, ctx, row, text, true);
          // Shown as it was, a card can't move.
          if (ctx.readOnly) {
            repick(row);
            drawnCards.push({ row, key, text, note, el: card, titleEl: title, nameEl, repick });
            continue;
          }
          card.setAttribute("draggable", "true");
          // Moved to two columns at once on two devices: the other column is offered.
          conflictChip(card, row, p.group!, (value) => ctx.editRow(row, p.group!, value));
          const meta: CardMeta = { row, column, colIndex, text, others, card };
          cardMeta.set(card, meta);
          // The keyboard and touch way to move a card.
          const moveTo = card.createEl("select", { cls: "dropdown gz-move", attr: { "aria-label": `Move ${text}` } });
          moveTo.createEl("option", { text: "Move to…", value: "" });
          for (let j = 0; j < otherTitles.length; j++) moveTo.createEl("option", { text: otherTitles[j], value: String(j) });
          card.setAttribute("aria-keyshortcuts", "Shift+ArrowLeft Shift+ArrowRight");
          repick(row);
          drawnCards.push({
            row, key, text, note, el: card, titleEl: title, nameEl, repick,
            updateMeta: (nextRow, nextText) => {
              meta.row = nextRow;
              if (meta.text !== nextText) {
                meta.text = nextText;
                moveTo.setAttribute("aria-label", `Move ${nextText}`);
              }
            },
          });
          // A board that picks nothing still lets the keys reach a card, to move it.
          if (!card.hasAttribute("tabindex")) rove(card);
          if (keyStr !== undefined && keyStr === refocus?.key) toFocus = refocus.onCard ? card : moveTo;
        }
      }
      drawnBoard = { readOnly: !!ctx.readOnly, columns: drawnCols };
      if (toFocus) toFocus.focus();
      if (scrolled) root.scrollLeft = scrolled;
    };
    return { update: (data) => draw(rowsOf(data)) };
  },
};
