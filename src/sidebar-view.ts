import { FileView, ItemView, Notice, type WorkspaceLeaf } from "obsidian";
import { when } from "./activity-view.ts";
import { AsksCard } from "./app-asks.ts";
import { openCapture, openCaptureWith, undoNotice } from "./capture-command.ts";
import { buildMap, type VaultMap } from "./map.ts";
import type GizmoPlugin from "./main.ts";
import { runningText, sidebarModel, type SidebarModel } from "./sidebar.ts";
import { appData } from "./since.ts";
import { openSession } from "./views/timer.ts";
import { toTime } from "./time.ts";
import { folderDep } from "./deps.ts";
import { logFolder } from "./ledger.ts";
import { awayRanges, awayText, currentAway, endLabel } from "./away.ts";
import { endAwayNow } from "./away-command.ts";
import { VIEW_TYPE } from "./view.ts";

export const HOME_VIEW = "gizmo-home";

/**
 * Gizmo in the sidebar: Do or find…, what needs the person (Next's asks, answered the same way),
 * and every app with where it stands, how many asks wait on it, and its latest change. Drawn again
 * 200 ms after the last change, and only while it can be seen.
 */
export class HomeView extends ItemView {
  private plugin: GizmoPlugin;
  private timer: number | undefined;
  private drawing = 0;
  /** Something changed while the sidebar was out of sight: drawn when it shows again. */
  private stale = false;
  private card: AsksCard | undefined;
  /** Stops hearing of new rows in the logs the apps' counts were read from. */
  private unlisten: (() => void) | undefined;
  /** Stops hearing of new rows in the lists stopwatches save to, and the next minute's redraw while one runs. */
  private stopRunning: (() => void) | undefined;
  private minute: number | undefined;
  private closed = false;

  constructor(leaf: WorkspaceLeaf, plugin: GizmoPlugin) {
    super(leaf);
    this.plugin = plugin;
  }

  getViewType(): string { return HOME_VIEW; }
  getDisplayText(): string { return "Gizmo"; }
  getIcon(): string { return "layout-dashboard"; }

  async onOpen(): Promise<void> {
    const later = () => this.schedule();
    this.register(this.plugin.onGrantsChange(later));
    this.register(this.plugin.activity.onChange(later));
    this.register(this.plugin.onHeadline(later));
    this.register(this.plugin.since.marks.onChange(later));
    const bg = this.plugin.background;
    if (bg) {
      this.register(bg.onIndexChange(later));
      this.register(bg.asks.subscribe(later));
    }
    this.registerEvent(this.app.workspace.on("layout-change", () => { if (this.stale && this.shown()) this.schedule(); }));
    void this.draw();
  }

  async onClose(): Promise<void> {
    this.closed = true;
    window.clearTimeout(this.timer);
    this.card?.stop();
    this.unlisten?.();
    this.stopRunning?.();
    window.clearTimeout(this.minute);
  }

  private shown(): boolean {
    return this.containerEl.isShown();
  }

  private schedule(): void {
    if (!this.shown()) {
      this.stale = true;
      return;
    }
    window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => void this.draw(), 200);
  }

  /** The model as it is now: the map's apps (as the automation map reads them) and Next's asks. */
  private async model(): Promise<SidebarModel> {
    const plugin = this.plugin;
    const activity = await plugin.activity.list();
    const map = buildMap(plugin.background?.list() ?? [], plugin.store.grants, plugin.lenses.lenses(), activity);
    return sidebarModel(map, plugin.background?.asks.list() ?? [], plugin.headlines, await this.arrived(map), await this.running(map));
  }

  /**
   * The stopwatches running in allowed apps, as their figure line says it (see runningText), read
   * from the open rows in the lists they save to, so a session started on another device or in a
   * closed tab shows too. A new line in those lists' logs draws the sidebar again, and so does each
   * minute while one runs.
   */
  private async running(map: VaultMap): Promise<Map<string, string>> {
    const bg = this.plugin.background;
    const out = new Map<string, string>();
    const deps = new Set<string>();
    const now = Date.now();
    await Promise.all(map.apps.filter((a) => a.state === "allowed").map(async (a) => {
      const spec = bg?.spec(a.path);
      const watches = spec?.panels.filter((ps) => ps.panel.view === "timer" && ps.panel.minutes === undefined) ?? [];
      if (!spec || !watches.length) return;
      for (const d of appData(spec, a.dataPath)) deps.add(folderDep(logFolder(d.dataPath)));
      for (const ps of watches) {
        const ev = await bg!.evaluate(a.path, ps);
        const since = "rows" in ev ? toTime(openSession(ev.panel, ev.rows)?.at) : undefined;
        if (since !== undefined && !out.has(a.path)) out.set(a.path, runningText(ps.panel.title ?? ps.panel.label ?? a.name, since, now));
      }
    }));
    this.stopRunning?.();
    window.clearTimeout(this.minute);
    if (this.closed) return out;
    this.stopRunning = this.plugin.dataLayer.subscribe(deps, () => this.schedule());
    if (out.size) this.minute = window.setTimeout(() => this.schedule(), 60_000 - (now % 60_000));
    return out;
  }

  /**
   * How many rows came into each allowed app since the person last looked at it here (see
   * Since.count), but one open in a tab, where what comes is in view. A new line in a log of any of
   * their data notes draws the sidebar again.
   */
  private async arrived(map: VaultMap): Promise<Map<string, number>> {
    const plugin = this.plugin;
    const out = new Map<string, number>();
    const deps = new Set<string>();
    const open = new Set(this.app.workspace.getLeavesOfType(VIEW_TYPE).flatMap((l) => (l.view instanceof FileView && l.view.file ? [l.view.file.path] : [])));
    await Promise.all(map.apps.filter((a) => a.state === "allowed" && !open.has(a.path)).map(async (a) => {
      const spec = plugin.background?.spec(a.path);
      if (!spec) return;
      const data = appData(spec, a.dataPath);
      for (const d of data) deps.add(folderDep(logFolder(d.dataPath)));
      const n = await plugin.since.count(a.path, data).catch(() => 0);
      if (n) out.set(a.path, n);
    }));
    this.unlisten?.();
    // Closed while the counts were read: nothing would stop what is subscribed now.
    if (!this.closed) this.unlisten = plugin.dataLayer.subscribe(deps, () => this.schedule());
    return out;
  }

  private async draw(): Promise<void> {
    const run = ++this.drawing;
    const model = await this.model();
    if (run !== this.drawing) return;
    this.stale = false;
    const plugin = this.plugin;
    const el = this.contentEl;
    el.empty();
    this.card?.stop();
    const box = el.createDiv({ cls: "gizmo gz-home" });
    const find = box.createEl("button", { cls: "gz-home-find", text: "Do or find…", attr: { type: "button" } });
    find.addEventListener("click", () => openCapture(plugin));
    const now = new Date();
    const away = currentAway(awayRanges(plugin.store.away), now.getTime());
    if (away) {
      const line = box.createDiv({ cls: "gz-home-away" });
      line.createSpan({ text: awayText(away, now) });
      line.createEl("button", { cls: "gz-small", text: endLabel(away, now), attr: { type: "button" } }).addEventListener("click", () => void endAwayNow(plugin));
    }

    const needs = box.createDiv({ cls: "gz-home-section" });
    needs.createDiv({ cls: "gz-home-heading", text: model.asks.length ? `Needs you · ${model.asks.length}` : "Needs you" });
    const asksAt = needs.createDiv();
    const bg = plugin.background;
    if (!model.asks.length || !bg) needs.createDiv({ cls: "gz-muted gz-home-empty", text: "Nothing needs you." });
    else {
      this.card = new AsksCard({
        asks: {
          list: () => bg.asks.list(),
          subscribe: (cb) => bg.asks.subscribe(cb),
          settle: (ask, how) => bg.settleAsk(ask, how),
          skip: (id) => bg.skipAsk(id),
          run: (line) => bg.capture(line, undefined, true),
          fill: (line, cursor) => openCaptureWith(plugin, line, cursor),
          open: (path) => void this.app.workspace.openLinkText(path, "", false),
        },
        host: () => asksAt,
        said: (_at, text, entry) => undoNotice(plugin, text, entry),
        notify: (text) => new Notice(text),
      });
      this.card.draw();
    }

    const apps = box.createDiv({ cls: "gz-home-section" });
    apps.createDiv({ cls: "gz-home-heading", text: `Apps · ${model.apps.length}` });
    const ul = apps.createEl("ul", { cls: "gz-home-apps" });
    for (const a of model.apps) {
      const li = ul.createEl("li", { cls: `gz-home-app is-${a.state}` });
      const link = li.createEl("button", { cls: "gz-home-open", attr: { type: "button", title: `Open ${a.name}` } });
      link.createSpan({ cls: `gz-status ${a.state === "allowed" ? "is-ok" : a.state === "broken" ? "is-warn" : a.state === "blocked" ? "is-bad" : "is-off"}`, attr: { "aria-hidden": "true" } });
      link.createSpan({ cls: "gz-home-name", text: a.name });
      if (a.asks) link.createSpan({ cls: "gz-home-count", text: String(a.asks), attr: { "aria-label": `${a.asks} waiting` } });
      if (a.arrived) link.createSpan({ cls: "gz-home-arrived", text: `${a.arrived} new`, attr: { "aria-label": `${a.arrived} new since you last looked` } });
      if (a.stateText) link.createSpan({ cls: "gz-home-state gz-muted", text: a.stateText });
      link.addEventListener("click", () => void this.app.workspace.openLinkText(a.path, "", false));
      if (a.headline) li.createDiv({ cls: "gz-home-last gz-home-headline", text: a.headline });
      else if (a.last) li.createDiv({ cls: "gz-home-last gz-muted", text: `${when(a.last.at, now)} · ${a.last.what}` });
    }
    if (!model.apps.length) apps.createDiv({ cls: "gz-muted gz-home-empty", text: "No apps yet: a note with an app: line is one." });
  }
}

/** Opens the Gizmo sidebar, on the left, or shows it where it already is. */
export async function openHome(plugin: GizmoPlugin): Promise<void> {
  const { workspace } = plugin.app;
  const leaf = workspace.getLeavesOfType(HOME_VIEW)[0] ?? workspace.getLeftLeaf(false);
  if (!leaf) return;
  await leaf.setViewState({ type: HOME_VIEW, active: true });
  await workspace.revealLeaf(leaf);
}

export function registerHome(plugin: GizmoPlugin): void {
  plugin.registerView(HOME_VIEW, (leaf) => new HomeView(leaf, plugin));
  plugin.addCommand({ id: "open-sidebar", name: "Open sidebar", callback: () => void openHome(plugin) });
}
