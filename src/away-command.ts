import { Modal, Notice } from "obsidian";
import {
  awayRange, awayRanges, awayText, backText, currentAway, endAway, endLabel, endedAway, withAway, type Away,
} from "./away.ts";
import { TICK_MS } from "./background.ts";
import type { Rhythm } from "./expect.ts";
import type GizmoPlugin from "./main.ts";
import { basename } from "./store.ts";
import { pad } from "./time.ts";
import { listed } from "./text.ts";

/** A local date as a date field holds it: `2026-12-20`. */
const dateValue = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/** The apps away days can cover, by name: those with a rhythm or a streak, each with what it has. */
function coverable(plugin: GizmoPlugin): { path: string; name: string; what: string }[] {
  const bg = plugin.background;
  if (!bg) return [];
  return bg.list().flatMap((a) => {
    const spec = bg.spec(a.path);
    const rhythms = spec?.expect.filter((r): r is Rhythm => r.kind === "rhythm").map((r) => `every ${r.every} by ${r.byText}`) ?? [];
    const what = [...rhythms, ...(spec?.panels.some((ps) => ps.panel.agg === "streak") ? ["a streak"] : [])];
    return what.length ? [{ path: a.path, name: a.name, what: what.join(", ") }] : [];
  }).sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path));
}

/** Away days changed here: every app's asks are worked out again, and the sidebar draws them (it listens for any change to data.json). */
async function changed(plugin: GizmoPlugin, ranges: Away[]): Promise<void> {
  plugin.store.away = ranges;
  await plugin.saveSettings();
  plugin.background?.awayChanged();
  plugin.grantsChanged();
}

/** Ends the away days now, or takes away those still to come; their end is told at once. */
export async function endAwayNow(plugin: GizmoPlugin): Promise<void> {
  await changed(plugin, endAway(awayRanges(plugin.store.away), new Date()));
  await tellBack(plugin);
}

let telling = false;

/**
 * Says once what away days that ended left out, naming the apps, so nothing missed stays unseen;
 * that it was said is kept with them in data.json.
 */
async function tellBack(plugin: GizmoPlugin): Promise<void> {
  const bg = plugin.background;
  const ended = endedAway(awayRanges(plugin.store.away), Date.now());
  if (!bg || !ended || telling) return;
  telling = true;
  try {
    const left = await bg.leftOut(ended);
    if (!left) return;
    // Read again: away days set here, or synced in, while the apps were looked at stay.
    plugin.store.away = awayRanges(plugin.store.away).map((r) => (r.from === ended.from && r.to === ended.to ? { ...r, told: true as const } : r));
    await plugin.saveSettings();
    plugin.grantsChanged();
    // It stays until it is closed: what it names may be a dose to take now.
    new Notice(backText(left), 0);
  } finally {
    telling = false;
  }
}

/**
 * The Away window: the away days now or still to come, with End now; else a first and a last day,
 * and every app with a rhythm or a streak, each ticked, to untick those that must still ask.
 */
class AwayModal extends Modal {
  private plugin: GizmoPlugin;

  constructor(plugin: GizmoPlugin) {
    super(plugin.app);
    this.plugin = plugin;
  }

  onOpen(): void {
    this.titleEl.setText("Away");
    const box = this.contentEl.createDiv({ cls: "gizmo gz-away" });
    const now = new Date();
    const current = currentAway(awayRanges(this.plugin.store.away), now.getTime());
    if (current) return this.drawCurrent(box, current, now);
    this.drawForm(box, now);
  }

  onClose(): void {
    this.contentEl.empty();
  }

  private drawCurrent(box: HTMLElement, current: Away, now: Date): void {
    box.createEl("p", { cls: "gz-away-now", text: `${awayText(current, now)}.` });
    box.createEl("p", { text: `For ${listed(current.apps.map((p) => basename(p)))}, Next asks nothing, no push is sent, and streaks don't break.` });
    const row = box.createDiv({ cls: "modal-button-container" });
    row.createEl("button", { text: "Close" }).addEventListener("click", () => this.close());
    row.createEl("button", { cls: "mod-warning", text: endLabel(current, now) }).addEventListener("click", () => {
      this.close();
      void endAwayNow(this.plugin);
    });
  }

  private drawForm(box: HTMLElement, now: Date): void {
    box.createEl("p", {
      text: "While you are away, Next asks nothing about the ticked apps, no push is sent for them, and their streaks don't break. Untick an app whose misses you must still hear about, such as medication.",
    });
    const form = box.createEl("form");
    const days = form.createDiv({ cls: "gz-away-days" });
    const day = (label: string, value: Date) => {
      const field = days.createEl("label", { cls: "gz-away-day", text: label });
      const input = field.createEl("input", { type: "date" });
      input.value = dateValue(value);
      return input;
    };
    const first = day("First day", now);
    const last = day("Last day", new Date(now.getFullYear(), now.getMonth(), now.getDate() + 6));
    const apps = coverable(this.plugin);
    const ticks = new Map<string, HTMLInputElement>();
    if (!apps.length) form.createEl("p", { cls: "gz-muted", text: "No app has a rhythm or a streak yet." });
    const ul = form.createEl("ul", { cls: "gz-away-apps" });
    for (const a of apps) {
      const label = ul.createEl("li").createEl("label");
      const tick = label.createEl("input", { type: "checkbox" });
      tick.checked = true;
      ticks.set(a.path, tick);
      label.createSpan({ cls: "gz-away-name", text: a.name });
      label.createSpan({ cls: "gz-muted", text: a.what });
    }
    const said = form.createDiv({ cls: "gz-away-error", attr: { role: "alert" } });
    const row = form.createDiv({ cls: "modal-button-container" });
    row.createEl("button", { text: "Cancel", attr: { type: "button" } }).addEventListener("click", () => this.close());
    row.createEl("button", { cls: "mod-cta", text: "Set away days", attr: { type: "submit" } });
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const covered = apps.filter((a) => ticks.get(a.path)!.checked);
      const at = new Date();
      const r = awayRange(first.value, last.value, covered.map((a) => a.path), at);
      if ("error" in r) return void said.setText(r.error);
      this.close();
      void changed(this.plugin, withAway(awayRanges(this.plugin.store.away), r, at.getTime())).then(() => {
        new Notice(`${awayText(r, at)}. Next asks nothing about ${listed(covered.map((a) => a.name))}.`);
      });
    });
  }
}

/** "Away…", and the check, on the background's interval, that tells once what away days that ended left out. */
export function registerAway(plugin: GizmoPlugin): void {
  plugin.addCommand({ id: "away", name: "Away…", callback: () => new AwayModal(plugin).open() });
  plugin.registerInterval(window.setInterval(() => void tellBack(plugin), TICK_MS));
}
