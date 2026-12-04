import { handler } from "../handler.ts";
import { formatValue, type Row } from "../data.ts";
import { formatWith } from "../format.ts";
import { isPlainObject, readFields } from "../keys.ts";
import { rowIdOf } from "../ledger-store.ts";
import type { Chosen, Reconcile } from "../match.ts";
import { wallTime } from "../time.ts";
import { queue, type QueueItem } from "./queue.ts";

/** How many open rows the reconcile card lists, one by one; the rest are counted. */
const RECONCILE_ROWS = 20;

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * A kind's fields as the card writes them: their names in order, each one's type (a choice's list
 * is what a row from a file may be accepted with), and each value as the kind's note shows it.
 */
export interface CardFields {
  names: readonly string[];
  types: Record<string, string | string[]>;
  show(field: string, value: unknown): string;
}

/**
 * The fields of a kind note for the card: a field with a unit or a `format` shows in it, as in the
 * kind's other panels; any other number to the cent, as a bank's statement says it.
 */
export function cardFields(written: unknown, now: Date): CardFields {
  const fields = isPlainObject(written) ? written : {};
  const { info, types } = readFields(fields);
  return {
    names: Object.keys(fields),
    types,
    show: (field, v) => {
      const format = info[field]?.format;
      return format !== undefined ? formatWith(v, format, now) : formatValue(v, typeof v === "number" && !Number.isInteger(v) ? 2 : undefined);
    },
  };
}

/** A kind's row in a few words: its day, then what each field holds. */
function rowWords(row: Row, fields: CardFields): string {
  const t = wallTime(row.at);
  const day = t === undefined ? "" : `${MONTHS[new Date(t).getMonth()]} ${new Date(t).getDate()}`;
  const values = fields.names.filter((f) => row[f] !== undefined && row[f] !== null && row[f] !== "").map((f) => fields.show(f, row[f]));
  return [day, ...values].filter(Boolean).join(" · ");
}

/** What accepting or setting aside rows read from a file does: each is one entry in the log, Undo takes it back. */
export interface ReconcileActs {
  accept: (open: Reconcile["open"]) => Promise<void>;
  dismiss: (rows: Row[]) => Promise<void>;
}

type Open = Reconcile["open"][number];
/** A row's choices as the person changed them on its chips, by field: a choice, or null for none. */
type Picks = Record<string, string | null>;

/** Where a kind's rows are kept: the ledger, which lives until Obsidian closes, and the data note. */
export interface KeptIn {
  ledger: object;
  dataPath: string;
}

/**
 * What the person changed on the chips of a kind's rows, by where the rows are kept, then each
 * row's key: kept while the row waits, in any card drawn of them.
 */
const PICKED = new WeakMap<object, Map<string, Map<string, Picks>>>();

/** A row from a file as Accept takes it: with the choices its chips show. */
function asShown(o: Open, picks: Picks | undefined): Open {
  if (!o.set || !picks) return o;
  const set = { ...o.set };
  for (const [field, value] of Object.entries(picks)) {
    if (!o.set[field]) continue;
    if (value === null) delete set[field];
    else if (String(value) !== String(o.set[field].value)) set[field] = { value, how: "picked" };
  }
  return { ...o, set };
}

/**
 * Each choice a row from a file is accepted with, as a chip: its value, which the person can
 * change or take out, and, while it is unchanged, where it came from.
 */
function drawChoices(el: HTMLElement, set: Record<string, Chosen>, fields: CardFields, picks: Picks): void {
  for (const [field, chosen] of Object.entries(set)) {
    const choices = fields.types[field];
    if (!Array.isArray(choices)) continue;
    const current = () => (Object.hasOwn(picks, field) ? picks[field] : chosen.value);
    const chip = el.createSpan({ cls: "gz-reconcile-choice" });
    const select = chip.createEl("select", { cls: "dropdown", attr: { "aria-label": field, title: field } });
    select.createEl("option", { text: "None", value: "" });
    choices.forEach((c, k) => {
      const option = select.createEl("option", { text: String(c), value: String(k) });
      if (String(c) === String(current())) option.setAttr("selected", "");
    });
    const why = chip.createSpan({ cls: "gz-muted" });
    const say = () => why.setText(String(current()) !== String(chosen.value) ? "" : chosen.how === "planned" ? " · as planned" : chosen.how === "guessed" ? ` · guessed from “${chosen.from}”` : "");
    say();
    select.addEventListener("change", () => {
      picks[field] = select.value === "" ? null : choices[Number(select.value)];
      say();
    });
  }
}

/**
 * Rows read from a file that wait for a look: how they pair with what was logged, in four counts,
 * with Accept all; each open row with a dot (paired, or not logged), what it pairs with, Accept and
 * Not mine. Accepting a paired row pairs it; accepting one that pairs with nothing makes it logged,
 * with the choices on its chips; Not mine sets it aside. The rows are a queue (see queue.ts): Enter
 * accepts, x is Not mine, Space selects, ⇧Enter accepts the selection, else every row. `home` keeps
 * the focus and the selection while the card is drawn again; the choices changed on chips are kept
 * by where the rows are kept, `keptIn`.
 */
export function renderReconcile(host: HTMLElement, r: Reconcile, fields: CardFields, act: ReconcileActs, home: object, keptIn: KeptIn): HTMLElement {
  const card = host.createDiv({ cls: "gz-card gz-hand-edit gz-reconcile" });
  const n = r.open.length;
  card.createDiv({ cls: "gz-title", text: `${n} ${n === 1 ? "row" : "rows"} from a file to check` });
  const { pairs, attestedOnly, loggedOnly, loggedTwice } = r.counts;
  const counts = card.createDiv({ cls: "gz-reconcile-counts" });
  for (const [count, words] of [[pairs, "pair with rows you logged"], [attestedOnly, "only in the file"], [loggedOnly, "only logged"], [loggedTwice, "logged twice"]] as const) {
    const c = counts.createSpan({ cls: "gz-reconcile-count" });
    c.createSpan({ cls: "gz-reconcile-n", text: String(count) });
    c.createSpan({ text: ` ${words}` });
  }
  const buttons: HTMLButtonElement[] = [];
  let running = false;
  const run = async (fn: () => Promise<unknown>) => {
    if (running) return;
    running = true;
    for (const x of buttons) x.disabled = true;
    try {
      await fn();
    } finally {
      running = false;
      for (const x of buttons) x.disabled = false;
    }
  };
  const button = (row: HTMLElement, text: string, cta: boolean, fn: () => Promise<void>, title?: string) => {
    const b = row.createEl("button", { text, ...(cta && { cls: "mod-cta" }), ...(title && { attr: { title } }) });
    buttons.push(b);
    b.addEventListener("click", handler(() => run(fn)));
  };
  const keyOf = (row: Row, i: number) => rowIdOf(row) ?? `#${i}`;
  const notes = PICKED.get(keptIn.ledger) ?? new Map<string, Map<string, Picks>>();
  PICKED.set(keptIn.ledger, notes);
  const picked = notes.get(keptIn.dataPath) ?? new Map<string, Picks>();
  notes.set(keptIn.dataPath, picked);
  const present = new Set(r.open.map((o, i) => keyOf(o.row, i)));
  for (const k of picked.keys()) if (!present.has(k)) picked.delete(k);
  const shownAs = (o: Open, i: number) => asShown(o, picked.get(keyOf(o.row, i)));
  const every = () => r.open.map(shownAs);
  button(card.createDiv({ cls: "gz-actions" }), "Accept all", true, () => act.accept(every()), "Accept all (Shift+Enter)");
  const ul = card.createEl("ul", { cls: "gz-reconcile-rows" });
  const shown = r.open.slice(0, RECONCILE_ROWS);
  const items = shown.map((o, i): QueueItem => {
    const li = ul.createEl("li");
    li.createSpan({ cls: `gz-status ${o.pair ? "is-ok" : "is-warn"}`, attr: { "aria-hidden": "true" } });
    const what = li.createDiv({ cls: "gz-reconcile-what" });
    what.createSpan({ cls: "gz-reconcile-row", text: rowWords(o.row, fields) });
    what.createSpan({ cls: "gz-muted", text: o.pair ? ` pairs with ${rowWords(o.pair, fields)}` : " · not logged" });
    if (o.set) {
      const picks = picked.get(keyOf(o.row, i)) ?? {};
      picked.set(keyOf(o.row, i), picks);
      drawChoices(what.createDiv({ cls: "gz-reconcile-set" }), o.set, fields, picks);
    }
    const row = li.createDiv({ cls: "gz-actions" });
    button(row, "Accept", false, () => act.accept([shownAs(o, i)]), "Accept (Enter)");
    button(row, "Not mine", false, () => act.dismiss([o.row]), "Not mine (x)");
    return { key: keyOf(o.row, i), el: li, primary: () => act.accept([shownAs(o, i)]), secondary: () => act.dismiss([o.row]) };
  });
  const chosen = (keys: string[]) => shown.flatMap((o, i) => (keys.includes(keyOf(o.row, i)) ? [shownAs(o, i)] : []));
  const bar = card.createDiv({ cls: "gz-queue-bulk", attr: { role: "toolbar", "aria-label": "Selected rows" } });
  queue(ul, items, {
    home,
    run,
    all: (keys) => act.accept(keys ? chosen(keys) : every()),
    select: { bar, actions: [["Accept", (keys) => act.accept(chosen(keys))], ["Not mine", (keys) => act.dismiss(chosen(keys).map((o) => o.row))]] },
  });
  if (n > RECONCILE_ROWS) card.createDiv({ cls: "gz-muted", text: `and ${n - RECONCILE_ROWS} more; Accept all takes them too` });
  card.createDiv({ cls: "gz-queue-keys gz-muted", text: "↑↓ move · Enter accept · x not mine · Space select · Shift+Enter accept the selection, or all" });
  return card;
}
