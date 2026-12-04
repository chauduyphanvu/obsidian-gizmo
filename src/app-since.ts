import type { Row } from "./data.ts";
import { rowIdOf } from "./ledger-store.ts";
import { sinceText, type AppData, type Since } from "./since.ts";

/** The views whose rows carry a dot when they came since the person last looked. */
export const DOTTED_VIEWS = ["table", "list", "board"];

/** What the line asks of the app it is in. */
export interface SinceHooks {
  now(): Date;
  /** Draws the panels that show rows again, so the rows that came carry their dot. */
  redrawRows(): void;
  /**
   * What opens the headline figure's Explain at what moved it since a time; undefined when the app
   * shows no figure it can explain, or the figure counts none of these rows that came (by id).
   */
  explainer(rows: ReadonlySet<string>): Promise<((from: number) => void) | undefined>;
}

/**
 * In an app's own tab, the line under its title that says what came since the person last looked
 * here (see since.ts), and which rows those are, for their dots. Worked out once, as the app first
 * shows, from the mark as it was; the mark then moves to that time, and again as the tab closes, so
 * the line and the dots tell the same rows while the tab stays open. Selecting the line opens the
 * headline figure's Explain at what moved it since then, when the figure counts a row that came.
 */
export class SinceLine {
  private since: Since;
  private path: string;
  private hooks: SinceHooks;
  private el: HTMLElement | undefined;
  private mark: number | undefined;
  private text: string | undefined;
  private rows = new Set<string>();
  private started = false;
  private stopped = false;

  constructor(since: Since, path: string, hooks: SinceHooks) {
    this.since = since;
    this.path = path;
    this.hooks = hooks;
  }

  /** Draws the line at the end of a header drawn afresh, under the app's title. */
  place(parent: HTMLElement): void {
    this.el = parent.createDiv({ cls: "gz-since" });
    this.fill();
  }

  /** The app shows: what came since the mark is worked out, and the mark moves to now. Only the first time. */
  start(data: AppData): void {
    if (this.started) return;
    this.started = true;
    const now = this.hooks.now().getTime();
    void (async () => {
      const mark = await this.since.marks.get(this.path);
      // Closed before the marks were read: the close already set the mark, to a later time.
      if (this.stopped) return;
      this.since.marks.set(this.path, now);
      if (mark === undefined) return;
      const a = await this.since.arrived(data, mark, now);
      const text = sinceText(a, mark, this.hooks.now());
      if (!text || this.stopped) return;
      this.mark = mark;
      this.text = text;
      this.rows = a.rows;
      this.fill();
      this.hooks.redrawRows();
    })();
  }

  /** Whether a row came since the person last looked. */
  has(row: Row): boolean {
    const id = rowIdOf(row);
    return id !== undefined && this.rows.has(id);
  }

  /** The tab closes: the person looked until now. */
  stop(): void {
    if (this.started && !this.stopped) this.since.marks.set(this.path, this.hooks.now().getTime());
    this.stopped = true;
  }

  private fill(): void {
    const el = this.el;
    if (!el || this.text === undefined || this.mark === undefined) return;
    el.empty();
    const said = el.createSpan({ text: this.text });
    const from = this.mark;
    void this.hooks.explainer(this.rows).then((open) => {
      if (!open || !said.isConnected) return;
      const b = el.createEl("button", { cls: "gz-since-open", text: said.textContent ?? "", attr: { type: "button", title: "Show what moved the figure since then" } });
      b.addEventListener("click", () => open(from));
      said.replaceWith(b);
    });
  }
}
