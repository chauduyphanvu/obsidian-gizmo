import { textOf } from "./text.ts";
import { handler } from "./handler.ts";
import { PolicyModal } from "./policy-command.ts";
import { ItemView, MarkdownView, Modal, Notice, TFile, parseYaml, type ViewStateResult, type WorkspaceLeaf } from "obsidian";
import { dryLines } from "./background-shortcuts.ts";
import { openActivity, when } from "./activity-view.ts";
import { blockKey, parseHosted } from "./hosted.ts";
import { logFileParts, logFolder } from "./ledger.ts";
import { listsOf, readMark } from "./ledger-store.ts";
import { askToTrash, copyShortcutLink } from "./link-command.ts";
import type GizmoPlugin from "./main.ts";
import { mapCanvas } from "./map-canvas.ts";
import {
  ASK_GROUPS, buildMap, dataLeftBehind, gizmoBlocks, withoutSyncCopies, writersOf, type AppSummary, type Ask, type DataLeft, type MapApp, type MapEmbed, type MapLens, type VaultMap,
} from "./map.ts";
import { writersOf as storedWriters } from "./stored.ts";
import { describePermission } from "./permissions.ts";
import { basename, dataPathOf, isKind } from "./store.ts";
import { pluginFiles, vaultFrontmatter, vaultStorePath } from "./host.ts";
import { beatsIn, otherTriggerFiles } from "./device.ts";
import { dayIn } from "./time.ts";
import { isFigure } from "./panel.ts";
import { trashDataLeft } from "./vault-ops.ts";

export const MAP_VIEW = "gizmo-map";

const STATE_WORDS: Record<MapApp["state"], string> = {
  "allowed": "Allowed", "not-opened": "Never opened", "revoked": "Not allowed: you revoked it", "paused": "Paused (asks for more)", "blocked": "Blocked by your policy",
  "broken": "Needs a fix",
};
/** A state as the summary counts it: "2 allowed, 1 revoked". */
const countWords = (s: MapApp["state"]) => (s === "revoked" ? "revoked" : STATE_WORDS[s].toLowerCase());

/**
 * Every app in the vault on one page: what each may do, what makes it act and when it last
 * changed something, with Revoke. With a note set, it starts with the apps that can change that note.
 */
export class MapView extends ItemView {
  private plugin: GizmoPlugin;
  private note: string | undefined;
  private query = "";
  private timer: number | undefined;
  /** Draws the map again when an app note that went stops waiting for a sync's rename to bring it back. */
  private leftTimer: number | undefined;
  private rendering = 0;

  constructor(leaf: WorkspaceLeaf, plugin: GizmoPlugin) {
    super(leaf);
    this.plugin = plugin;
  }

  getViewType(): string { return MAP_VIEW; }
  getDisplayText(): string { return "Automation map"; }
  getIcon(): string { return "network"; }

  getState(): Record<string, unknown> {
    return { note: this.note };
  }

  async setState(state: unknown, result: ViewStateResult): Promise<void> {
    const note = (state as { note?: unknown } | null)?.note;
    this.note = typeof note === "string" ? note : undefined;
    await super.setState(state, result);
    this.render();
  }

  async onOpen(): Promise<void> {
    const later = () => this.schedule();
    this.register(this.plugin.onGrantsChange(later));
    this.register(this.plugin.activity.onChange(later));
    const bg = this.plugin.background;
    if (bg) this.register(bg.onIndexChange(later));
    this.render();
  }

  async onClose(): Promise<void> {
    window.clearTimeout(this.timer);
    window.clearTimeout(this.leftTimer);
  }

  private schedule(): void {
    window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => this.render(), 200);
  }

  private render(): void {
    void this.draw();
  }

  private async draw(): Promise<void> {
    const run = ++this.rendering;
    const plugin = this.plugin;
    const apps = plugin.background?.list() ?? [];
    const activity = await plugin.activity.list();
    if (run !== this.rendering) return;
    const map = buildMap(apps, plugin.store.grants, plugin.lenses.lenses(), activity);
    const el = this.contentEl;
    el.empty();
    const box = el.createDiv({ cls: "gizmo gz-map" });

    const head = box.createDiv({ cls: "gz-map-head" });
    const filter = head.createEl("input", { type: "search", placeholder: "Filter apps", value: this.query });
    filter.addEventListener("input", () => {
      this.query = filter.value;
      this.drawApps(list, map);
      this.drawInNotes(inNotes, map);
    });
    head.createEl("button", { text: "Save as canvas" }).addEventListener("click", () => void saveMapCanvas(plugin));
    this.drawPolicy(box, map);
    if (this.note) this.drawWriters(box, this.note, apps, activity);
    const counts = (["allowed", "broken", "blocked", "not-opened", "revoked", "paused"] as const).map((s) => [s, map.apps.filter((a) => a.state === s).length] as const);
    box.createDiv({
      cls: "gz-muted gz-map-summary",
      text: `${map.apps.length} ${map.apps.length === 1 ? "app" : "apps"}: ${counts.filter(([, n]) => n).map(([s, n]) => `${n} ${countWords(s)}`).join(", ") || "none yet"}`,
    });
    const list = box.createDiv({ cls: "gz-map-apps" });
    this.drawApps(list, map);
    const inNotes = box.createDiv();
    this.drawInNotes(inNotes, map);
    this.drawShared(box, apps);
    void this.drawLeft(box.createDiv(), run, map.embeds).catch(() => {});
    this.drawCaptureKeys(box);
  }

  /**
   * Data notes and log folders Gizmo made that no app, kind, `store:` or gizmo block allowed points
   * at any more, each with Open and Move to trash.
   */
  private async drawLeft(el: HTMLElement, run: number, embeds: MapEmbed[]): Promise<void> {
    const bg = this.plugin.background;
    if (!bg) return;
    const { vault, metadataCache } = this.app;
    const marked = vault.getMarkdownFiles().filter((f) => readMark(metadataCache.getFileCache(f)?.frontmatter) !== undefined).map((f) => f.path);
    const logged = vault.getAllFolders().filter((f) => f.name === "log" && f.path.endsWith("/log") && f.children.some((c) => c instanceof TFile && logFileParts(c.path)))
      .map((f) => `${f.path.slice(0, -"/log".length)}.md`);
    const kept = bg.dataNotes();
    for (const path of await this.blockStores(embeds)) kept.paths.add(path);
    window.clearTimeout(this.leftTimer);
    if (kept.until !== undefined) this.leftTimer = window.setTimeout(() => this.render(), Math.max(0, kept.until - Date.now()) + 1000);
    const ledger = this.plugin.dataLayer.ledger;
    const appOf = new Map(bg.list().map((a) => [a.dataPath, a.path]));
    const frontmatter = vaultFrontmatter(this.app);
    const left = await withoutSyncCopies(
      dataLeftBehind(marked, logged, kept.paths, (path) => vault.getFileByPath(path) !== null),
      kept.paths,
      async (dataPath, paths) => {
        const app = appOf.get(dataPath);
        return ledger ? ledger.copiesOf(dataPath, paths, (app === undefined ? undefined : frontmatter(app)) ?? {}) : [];
      },
    );
    const shown = await Promise.all(left.map(async (d) => ({ ...d, ...(await this.leftSize(d)) })));
    if (run !== this.rendering || !shown.length) return;
    el.createEl("h4", { text: "Data with no app" });
    el.createDiv({ cls: "gz-muted", text: "Gizmo kept these for an app or kind that is gone. Bases, Dataview and search still count their rows." });
    const now = new Date();
    for (const d of shown) {
      const card = el.createDiv({ cls: "gz-card gz-map-app gz-map-left" });
      const head = card.createDiv({ cls: "gz-map-app-head" });
      if (d.note) this.link(head, d.dataPath, basename(d.dataPath), "gz-title");
      else head.createSpan({ cls: "gz-title", text: basename(d.dataPath) });
      const actions = head.createDiv({ cls: "gz-map-actions" });
      if (d.note) actions.createEl("button", { text: "Open" }).addEventListener("click", () => void this.app.workspace.openLinkText(d.dataPath, "", false));
      actions.createEl("button", { text: "Move to trash" }).addEventListener("click", handler(() => this.trashLeft(d, d.rows)));
      const what = d.note && d.log ? "The data note and its event log" : d.note ? "The data note" : `The event log in ${logFolder(d.dataPath)}`;
      card.createDiv({ cls: "gz-muted", text: `${what}: ${d.rows} ${d.rows === 1 ? "row" : "rows"}${d.at ? `, last changed ${when(d.at, now)}` : ""}` });
    }
  }

  /** The data notes that gizmo blocks you allowed keep in a note of their own choosing (`store`). */
  private async blockStores(embeds: MapEmbed[]): Promise<string[]> {
    if (!embeds.length) return [];
    const byHost = new Map<string, MapEmbed[]>();
    for (const embed of embeds) {
      const list = byHost.get(embed.hostPath);
      if (list) list.push(embed);
      else byHost.set(embed.hostPath, [embed]);
    }
    const storePath = vaultStorePath(this.app);
    const out: string[] = [];
    await Promise.all([...byHost].map(async ([hostPath, list]) => {
      const file = this.app.vault.getFileByPath(hostPath);
      if (!file) return;
      const blocks = gizmoBlocks(await this.app.vault.cachedRead(file));
      const byKey = new Map<string, string>();
      for (const b of blocks) byKey.set(blockKey(hostPath, b), b);
      for (const embed of list) {
        const source = byKey.get(embed.key);
        if (source === undefined) continue;
        try {
          const block = parseHosted(parseYaml(source));
          const store = block && "kind" in block && block.kind === "embed" ? block.definition.store : undefined;
          if (typeof store === "string") out.push(dataPathOf(store, hostPath, storePath));
        } catch {
          // Ignore malformed YAML.
        }
      }
    }));
    return out;
  }

  /** How many rows data left behind holds, as its log folds them or, with no log, as its note holds them; and when one of its files last changed. */
  private async leftSize(d: DataLeft): Promise<{ rows: number; at: number }> {
    const vault = this.app.vault;
    const note = vault.getFileByPath(d.dataPath);
    const lists = d.log
      ? (await this.plugin.dataLayer.ledger?.state(d.dataPath, {}).catch(() => undefined))?.lists.values()
      : note && Object.values(listsOf(this.app.metadataCache.getFileCache(note)?.frontmatter).lists);
    const rows = [...(lists ?? [])].reduce((n, l) => n + l.rows.length, 0);
    const files = [note, ...(vault.getFolderByPath(logFolder(d.dataPath))?.children ?? [])].filter((f): f is TFile => f instanceof TFile);
    return { rows, at: Math.max(0, ...files.map((f) => f.stat.mtime)) };
  }

  /** Moves data left behind to the trash, the note and its log folder together, once the person says so. */
  private async trashLeft(d: DataLeft, rows: number): Promise<void> {
    const { vault, metadataCache, fileManager } = this.app;
    const name = basename(d.dataPath);
    const lines = [
      ...(d.note ? [`${name}, with ${rows} ${rows === 1 ? "row" : "rows"}`] : []),
      ...(d.log ? [`Its event log, ${logFolder(d.dataPath)}`] : []),
    ];
    const note = "No app, kind or store key points at it any more. Your trash setting says where it goes, and you can bring it back from there.";
    if (!(await askToTrash(this.app, `Move ${name} to the trash?`, lines, note, "Move to trash"))) return;
    // An app may have come back for it while the window was open.
    if (this.plugin.background?.dataNotes().paths.has(d.dataPath)) return void new Notice(`${name} belongs to an app again; nothing was moved`);
    const moved = await trashDataLeft({
      marked: (path) => {
        const f = vault.getFileByPath(path);
        return !!f && readMark(metadataCache.getFileCache(f)?.frontmatter) !== undefined;
      },
      children: (folder) => vault.getFolderByPath(folder)?.children.map((c) => ({ path: c.path, folder: !(c instanceof TFile) })),
      trash: async (path) => {
        const f = vault.getAbstractFileByPath(path);
        if (f) await fileManager.trashFile(f);
      },
    }, d.dataPath).catch((e: Error) => {
      new Notice(`Couldn't move ${name} to the trash: ${e.message}`);
      return undefined;
    });
    if (!moved) return;
    const kept = d.log && !moved.some((p) => p !== d.dataPath) ? ` ${logFolder(d.dataPath)} holds files Gizmo didn't make, so it stays.` : "";
    new Notice(moved.length ? `Moved ${moved.join(" and ")} to the trash.${kept}` : `Nothing was moved: ${name} has changed since.${kept}`);
    this.render();
  }

  /** Each shared kind with the writers this vault decided about: Remove ends what comes from one; what came stays. */
  private drawShared(el: HTMLElement, apps: AppSummary[]): void {
    const shared = apps.filter((a) => a.shared);
    if (!shared.length) return;
    el.createEl("h4", { text: "Shared kinds" });
    const plugin = this.plugin;
    const waiting = plugin.background?.asks.list().filter((a) => a.id.startsWith("writer\n")) ?? [];
    for (const a of shared) {
      const card = el.createDiv({ cls: "gz-card gz-map-app gz-map-shared" });
      const head = card.createDiv({ cls: "gz-map-app-head" });
      this.link(head, a.path, a.name, "gz-title");
      card.createDiv({ cls: "gz-muted", text: `Shared through ${a.shared!.host}. Rows from the writers you accept count as logged.` });
      const writers = Object.entries(storedWriters(plugin.store, a.path)).sort(([, x], [, y]) => x.name.localeCompare(y.name));
      const asked = waiting.filter((w) => w.path === a.path);
      if (!writers.length && !asked.length) card.createDiv({ cls: "gz-muted", text: "No one else has written to it yet." });
      const ul = card.createEl("ul", { cls: "gz-map-writer-list" });
      for (const [writer, w] of writers) {
        const li = ul.createEl("li");
        li.createSpan({ text: `${w.name}${w.guest ? " (guest page)" : ""}: ${w.state === "accepted" ? "accepted" : "removed; nothing more comes in from them"}` });
        const set = (state: "accepted" | "removed") => handler(async () => {
          (plugin.store.writers ??= {})[`${a.path}\n${writer}`] = { ...w, state, at: Date.now() };
          await plugin.saveSettings();
          new Notice(state === "removed"
            ? `${a.name}: rows from ${w.name} no longer come in. The rows of theirs already here stay; delete them like any row if you want them gone.`
            : `${a.name}: rows from ${w.name} come in again, from what they send next`);
          this.render();
        });
        const row = li.createSpan({ cls: "gz-map-actions" });
        if (w.state === "accepted") row.createEl("button", { text: "Remove" }).addEventListener("click", set("removed"));
        else row.createEl("button", { text: "Accept again" }).addEventListener("click", set("accepted"));
      }
      for (const ask of asked) ul.createEl("li", { cls: "gz-muted", text: `${ask.text.replace(/^Accept rows from (.*?) in .*$/, "$1")}: waits in Next to be accepted` });
    }
  }

  /** Whether a data policy is applied, and when its note says something else, a way to review it. */
  private drawPolicy(el: HTMLElement, map: VaultMap): void {
    const plugin = this.plugin;
    const pending = plugin.policyPending();
    if (!plugin.store.policy && !pending) return;
    const card = el.createDiv({ cls: `gz-card gz-map-policy${pending ? " is-pending" : ""}` });
    const blocked = map.apps.filter((a) => a.state === "blocked").length;
    card.createSpan({
      text: pending && !plugin.store.policy
        ? "Gizmo policy.md isn't applied yet; until it is, apps ask for everything as before."
        : pending
          ? "Gizmo policy.md has changes that aren't applied yet; apps follow the policy as it was."
          : `Your data policy is applied: ${blocked ? `${blocked} ${blocked === 1 ? "app is" : "apps are"} blocked by it` : "every app fits it"}.`,
    });
    card.createEl("button", { text: pending ? "Review and apply" : "Review" }).addEventListener("click", () => new PolicyModal(plugin).open());
  }

  /** Capture links' keys, each with the names it runs without asking, and Revoke. */
  private drawCaptureKeys(el: HTMLElement): void {
    const keys = Object.entries(this.plugin.store.captureKeys ?? {});
    if (!keys.length) return;
    el.createEl("h4", { text: "Capture links" });
    for (const [key, granted] of keys) {
      const names = Object.keys(granted).sort();
      const card = el.createDiv({ cls: "gz-card gz-map-app" });
      const head = card.createDiv({ cls: "gz-map-app-head" });
      head.createSpan({ cls: "gz-title", text: `Key ${key.slice(0, 4)}…` });
      head.createDiv({ cls: "gz-map-actions" }).createEl("button", { text: "Revoke" }).addEventListener("click", handler(async () => {
        await this.plugin.revokeCaptureKey(key);
        new Notice("That capture link's lines now ask before they run");
      }));
      card.createDiv({ cls: "gz-muted", text: names.length ? `Runs without asking: ${names.join(", ")}` : "Every line it sends asks first" });
    }
  }

  /** The filter's words, if any, in what is shown for an app. */
  private matches(...text: string[]): boolean {
    const q = this.query.trim().toLowerCase();
    return !q || text.join(" ").toLowerCase().includes(q);
  }

  /** Embeds and lenses, as far as the filter leaves them. */
  private drawInNotes(el: HTMLElement, map: VaultMap): void {
    el.empty();
    const embeds = map.embeds.filter((e) => this.matches(e.hostPath));
    if (embeds.length) {
      el.createEl("h4", { text: "Apps inside notes" });
      for (const embed of embeds) void this.drawEmbed(el.createDiv({ cls: "gz-card gz-map-app" }), embed);
    }
    const lenses = map.lenses.filter((l) => this.matches(l.name, l.scope, l.path));
    if (lenses.length) {
      el.createEl("h4", { text: "Lenses" });
      for (const lens of lenses) this.drawLens(el.createDiv({ cls: "gz-card gz-map-app" }), lens);
    }
  }

  /** The apps that can change one note, from their keys and from what the log saw. */
  private drawWriters(box: HTMLElement, note: string, apps: ReturnType<NonNullable<GizmoPlugin["background"]>["list"]>, activity: Awaited<ReturnType<GizmoPlugin["activity"]["list"]>>): void {
    const card = box.createDiv({ cls: "gz-card gz-map-writers" });
    card.createDiv({ cls: "gz-title", text: `Apps that can change ${basename(note)}` });
    // A kind's rows are what its note shows, though they are kept in its data note.
    const kind = isKind(vaultFrontmatter(this.app)(note)) ? apps.find((a) => a.path === note)?.dataPath : undefined;
    const writers = writersOf(note, apps, activity, (scope, path) => this.plugin.dataLayer.inScope(scope, path), kind);
    const embedded = Object.keys(this.plugin.store.grants).filter((k) => k.startsWith(`${note}#`));
    if (!writers.length && !embedded.length) card.createDiv({ cls: "gz-muted", text: "None: no app's keys let it change this note, and the log has no change to it." });
    const ul = card.createEl("ul");
    const now = new Date();
    for (const w of writers) {
      const li = ul.createEl("li");
      this.link(li, w.path, w.name);
      if (w.reason) li.createSpan({ text: `: ${w.reason}` });
      if (w.last) li.createDiv({ cls: "gz-muted", text: `Last: ${when(w.last.at, now)} · ${w.last.actor}: ${w.last.what}` });
    }
    if (embedded.length) ul.createEl("li", { text: `${embedded.length === 1 ? "A gizmo block" : `${embedded.length} gizmo blocks`} in this note (listed under Apps inside notes)` });
    card.createEl("button", { text: "Show every app" }).addEventListener("click", () => {
      this.note = undefined;
      this.render();
    });
  }

  private drawApps(list: HTMLElement, map: VaultMap): void {
    list.empty();
    const shown = map.apps.filter((a) => this.matches(a.name, a.description, a.path));
    if (!shown.length) list.createDiv({ cls: "gz-muted", text: map.apps.length ? "No app matches." : "No apps yet: a note whose properties start with app: is one." });
    for (const a of shown) this.drawApp(list.createDiv({ cls: "gz-card gz-map-app" }), a);
  }

  private drawApp(card: HTMLElement, a: MapApp): void {
    const head = card.createDiv({ cls: "gz-map-app-head" });
    this.link(head, a.path, a.name, "gz-title");
    head.createSpan({ cls: `gz-map-state is-${a.state}`, text: STATE_WORDS[a.state] });
    const actions = head.createDiv({ cls: "gz-map-actions" });
    actions.createEl("button", { text: "Activity" }).addEventListener("click", () => openActivity(this.plugin, a.path));
    if (a.state !== "not-opened" && a.state !== "revoked") {
      actions.createEl("button", { text: "Revoke" }).addEventListener("click", handler(async () => {
        await this.plugin.revoke(a.path);
        new Notice(`${a.name} is stopped; open it to allow it again`);
      }));
    }
    if (a.description) card.createDiv({ cls: "gz-muted gz-map-desc", text: a.description });
    if (a.policy?.violations.length) {
      const blocked = card.createDiv({ cls: "gz-map-blocked" });
      blocked.createDiv({ cls: "gz-label", text: "Breaks your policy" });
      const ul = blocked.createEl("ul");
      for (const v of a.policy.violations) ul.createEl("li", { text: v });
    } else if (a.policy) {
      card.createDiv({ cls: "gz-muted gz-map-fits", text: "Fits your policy" });
    }
    this.drawAsks(card, a.asks);

    const acts = card.createDiv({ cls: "gz-map-acts" });
    if (a.shortcuts.length || a.acts.length || a.watches.length || a.runBy.length) acts.createDiv({ cls: "gz-label", text: "Acts" });
    const ul = acts.createEl("ul");
    for (const s of a.shortcuts) {
      const li = ul.createEl("li", { cls: "gz-map-shortcut" });
      const answers = isFigure(s);
      li.createSpan({ text: answers ? `Answers “${s.label}” (${s.id}) to its command or link` : `Shortcut “${s.label}” (${s.id}): from its command or link` });
      const row = li.createSpan({ cls: "gz-map-actions" });
      if (!answers && (a.state === "allowed" || a.state === "broken")) {
        row.createEl("button", { text: "Dry run" }).addEventListener("click", () => new DryRunModal(this.plugin, a.path, a.name, s).open());
      }
      row.createEl("button", { text: "Copy link" }).addEventListener("click", () => {
        const link = this.plugin.background?.shortcutLinks().find((l) => l.path === a.path && l.shortcut === s.id);
        if (link) copyShortcutLink(link);
      });
      row.createEl("button", { text: "New link key" }).addEventListener("click", handler(async () => {
        await this.plugin.resetLinkKey(a.path, s.id);
        new Notice(`Links to “${s.label}” copied before now ask before they run`);
      }));
    }
    // An alert's line in acts has Status; a state rule's and a rhythm's lines follow, with it too.
    const watches = [...a.watches];
    for (const line of a.acts) {
      const at = watches.findIndex((w) => w.line === line);
      if (at < 0) ul.createEl("li", { text: line });
      else this.watchLine(ul, a.path, watches.splice(at, 1)[0]);
    }
    for (const w of watches) this.watchLine(ul, a.path, w);
    for (const r of a.runBy) {
      const li = ul.createEl("li");
      li.createSpan({ text: `Runs “${r.do}” when ` });
      this.link(li, r.path, r.name);
      li.createSpan({ text: " asks" });
    }
    if (a.last) card.createDiv({ cls: "gz-muted gz-map-last", text: `Last change: ${when(a.last.at, new Date())} · ${a.last.actor}: ${a.last.what}` });
  }

  private watchLine(ul: HTMLElement, path: string, w: MapApp["watches"][number]): void {
    const li = ul.createEl("li", { cls: "gz-map-watch" });
    li.createSpan({ text: w.line });
    li.createSpan({ cls: "gz-map-actions" }).createEl("button", { text: "Status" }).addEventListener("click", () => openWatchStatus(this.plugin, path, w.key));
  }

  private drawAsks(card: HTMLElement, asks: Ask[]): void {
    if (!asks.length) {
      card.createDiv({ cls: "gz-muted", text: "Asks for nothing: it only reads and writes its own notes." });
      return;
    }
    const groups = card.createDiv({ cls: "gz-map-groups" });
    for (const group of ASK_GROUPS) {
      const mine = asks.filter((x) => x.group === group);
      if (!mine.length) continue;
      const g = groups.createDiv({ cls: "gz-map-group" });
      g.createDiv({ cls: "gz-label", text: group });
      const ul = g.createEl("ul");
      for (const ask of mine) {
        const li = ul.createEl("li");
        if (ask.isNew) li.createSpan({ cls: "gz-new", text: "New" });
        if (ask.covered) li.createSpan({ cls: "gz-covered-tag", text: "Policy", attr: { title: "Your data policy grants this without asking" } });
        li.createSpan({ text: ask.text + (ask.by.length ? ` — for ${ask.by.map((p) => `[[${basename(p)}]]`).join(", ")}` : "") });
      }
    }
  }

  /** A block's app, found in its note by the hash its grant is kept under. */
  private async drawEmbed(card: HTMLElement, embed: MapEmbed): Promise<void> {
    const head = card.createDiv({ cls: "gz-map-app-head" });
    head.createSpan({ cls: "gz-title", text: "A gizmo block in " });
    this.link(head, embed.hostPath, basename(embed.hostPath), "gz-title");
    const actions = head.createDiv({ cls: "gz-map-actions" });
    const file = this.app.vault.getFileByPath(embed.hostPath);
    const source = file ? gizmoBlocks(await this.app.vault.cachedRead(file)).find((b) => blockKey(embed.hostPath, b) === embed.key) : undefined;
    if (source === undefined) {
      card.createDiv({ cls: "gz-muted", text: "This block is no longer in the note; what it was allowed is kept until removed." });
      actions.createEl("button", { text: "Remove" }).addEventListener("click", () => void this.plugin.revoke(embed.key));
      return;
    }
    let what: string;
    try {
      const block = parseHosted(parseYaml(source));
      what = "kind" in block && block.kind === "app" ? `Shows [[${block.link}]]` : "Runs its own keys";
    } catch {
      what = "Its keys aren't YAML Gizmo can read";
    }
    card.createDiv({ cls: "gz-muted", text: what });
    actions.createEl("button", { text: "Revoke" }).addEventListener("click", () => void this.plugin.revoke(embed.key));
    this.drawAllowed(card, embed.allowed);
  }

  private drawLens(card: HTMLElement, lens: MapLens): void {
    const head = card.createDiv({ cls: "gz-map-app-head" });
    this.link(head, lens.path, lens.name, "gz-title");
    head.createSpan({ cls: `gz-map-state is-${lens.allowed ? "allowed" : "not-opened"}`, text: lens.allowed ? "Allowed" : "Not allowed yet" });
    if (lens.allowed) {
      head.createDiv({ cls: "gz-map-actions" }).createEl("button", { text: "Revoke" }).addEventListener("click", () => void this.plugin.revoke(lens.path));
    }
    card.createDiv({ cls: "gz-muted", text: `Shows on every note in ${lens.scope}` });
    if (lens.allowed) this.drawAllowed(card, lens.allowed);
  }

  private drawAllowed(card: HTMLElement, allowed: string[]): void {
    if (!allowed.length) return void card.createDiv({ cls: "gz-muted", text: "Allowed to do nothing beyond its own notes." });
    const ul = card.createEl("ul");
    for (const perm of allowed) ul.createEl("li", { text: describePermission(perm) });
  }

  private link(parent: HTMLElement, path: string, text: string, cls = ""): void {
    const a = parent.createEl("a", { cls: `internal-link ${cls}`.trim(), text, href: "#" });
    a.addEventListener("click", (e) => {
      e.preventDefault();
      void this.app.workspace.openLinkText(path, "", false);
    });
  }
}

/**
 * What a shortcut would change if it ran now, through every app its `then` reaches, worked out
 * without writing anything. A form's fields can be typed in, and it works it out again as you type.
 */
class DryRunModal extends Modal {
  private plugin: GizmoPlugin;
  private path: string;
  private name: string;
  private shortcut: MapApp["shortcuts"][number];
  private values: Record<string, string> = {};
  private timer: number | undefined;
  private run = 0;

  constructor(plugin: GizmoPlugin, path: string, name: string, shortcut: MapApp["shortcuts"][number]) {
    super(plugin.app);
    this.plugin = plugin;
    this.path = path;
    this.name = name;
    this.shortcut = shortcut;
  }

  onOpen(): void {
    this.titleEl.setText(`If “${this.shortcut.label}” in ${this.name} ran now`);
    const el = this.contentEl.createDiv({ cls: "gizmo gz-share gz-dry" });
    // Each field as the form draws it, holding what a link that left it out would save.
    const start = this.plugin.background?.formStart(this.path, this.shortcut.id);
    if (start) {
      const form = el.createDiv({ cls: "gz-dry-fields" });
      // An empty number is saved empty, as the form saves it; a link can't say empty, so it is left out.
      const changed = (field: string, value: string) => {
        if (value === "" && start.fields[field] === "number") delete this.values[field];
        else this.values[field] = value;
        window.clearTimeout(this.timer);
        this.timer = window.setTimeout(() => void this.show(list), 250);
      };
      for (const [field, type] of Object.entries(start.fields)) {
        const label = form.createEl("label", { cls: "gz-input" });
        label.createSpan({ cls: "gz-input-name", text: field });
        const value = start.row[field];
        if (value !== null && value !== undefined) this.values[field] = textOf(value);
        if (Array.isArray(type)) {
          const select = label.createEl("select", { cls: "dropdown" });
          for (const option of type) select.createEl("option", { text: String(option), value: String(option) });
          select.value = this.values[field] ?? "";
          select.addEventListener("change", () => changed(field, select.value));
        } else if (type === "checkbox") {
          const box = label.createEl("input", { type: "checkbox" });
          box.checked = value === true;
          box.addEventListener("change", () => changed(field, String(box.checked)));
        } else {
          const input = label.createEl("input", { type: ["number", "date", "time"].includes(type) ? type : "text", value: this.values[field] ?? "" });
          input.addEventListener("input", () => changed(field, input.value));
        }
      }
    }
    el.createEl("h4", { text: "It would:" });
    const list = el.createEl("ul", { cls: "gz-effects" });
    el.createEl("p", { cls: "gz-muted", text: "Worked out on copies of the notes it would change; nothing has been written." });
    void this.show(list);
  }

  onClose(): void {
    window.clearTimeout(this.timer);
    this.contentEl.empty();
  }

  private async show(list: HTMLElement): Promise<void> {
    const run = ++this.run;
    const params = this.shortcut.fields.length ? { ...this.values } : undefined;
    const steps = await this.plugin.background?.dryRun(this.path, this.shortcut.id, params);
    if (run !== this.run) return;
    list.empty();
    for (const line of dryLines(steps ?? [])) list.createEl("li", { text: line });
  }
}

/**
 * The status of an alert, state rule or rhythm (see alert-status.ts), as this device knows it: the
 * app's state as the map says it, every device's last word, and what the other devices kept.
 */
class WatchStatusModal extends Modal {
  private plugin: GizmoPlugin;
  private path: string;
  private key: string;

  constructor(plugin: GizmoPlugin, path: string, key: string) {
    super(plugin.app);
    this.plugin = plugin;
    this.path = path;
    this.key = key;
  }

  onOpen(): void {
    const bg = this.plugin.background;
    const app = bg?.list().find((a) => a.path === this.path);
    const title = app?.watches?.find((w) => w.key === this.key)?.title;
    this.titleEl.setText(app && title ? `Status of “${title}” in ${app.name}` : "Status");
    const el = this.contentEl.createDiv({ cls: "gizmo gz-watch-status" });
    const list = el.createEl("ul");
    void this.lines().then((lines) => {
      for (const line of lines ?? ["The app no longer has it."]) list.createEl("li", { text: line });
    });
  }

  onClose(): void {
    this.contentEl.empty();
  }

  private async lines(): Promise<string[] | undefined> {
    const plugin = this.plugin;
    const bg = plugin.background;
    if (!bg) return ["Background work isn't running on this device."];
    const files = pluginFiles(plugin);
    const [activity, beats, others] = await Promise.all([
      plugin.activity.list(),
      plugin.beat?.beats.length ? plugin.beat.beats : beatsIn(files).catch(() => []),
      otherTriggerFiles(files, plugin.device.id).catch(() => []),
    ]);
    const state = buildMap(bg.list(), plugin.store.grants, plugin.lenses.lenses(), activity).apps.find((a) => a.path === this.path)?.state ?? "not-opened";
    return bg.watchStatus(this.path, this.key, { state, beats, me: plugin.device.id, others });
  }
}

/** Opens the status of an app's alert, state rule or rhythm, by its key: why it tells you, or doesn't. */
export function openWatchStatus(plugin: GizmoPlugin, path: string, key: string): void {
  new WatchStatusModal(plugin, path, key).open();
}

/** Saves the map as a new canvas at the vault's top, never over one already there, and opens it. */
export async function saveMapCanvas(plugin: GizmoPlugin): Promise<void> {
  const vault = plugin.app.vault;
  const data = mapCanvas(plugin.background?.list() ?? [], (path) => !!vault.getFileByPath(path));
  const day = dayIn(Date.now());
  let path = `Gizmo map ${day}.canvas`;
  for (let n = 2; vault.getAbstractFileByPath(path); n++) path = `Gizmo map ${day} ${n}.canvas`;
  const file = await vault.create(path, JSON.stringify(data, null, "\t"));
  new Notice(`Saved the map as ${file.basename}`);
  await plugin.app.workspace.getLeaf("tab").openFile(file);
}

/** Opens the map (one tab, reused), optionally starting with the apps that can change a note. */
export async function openMap(plugin: GizmoPlugin, note?: string): Promise<void> {
  const ws = plugin.app.workspace;
  const leaf = ws.getLeavesOfType(MAP_VIEW)[0] ?? ws.getLeaf("tab");
  await leaf.setViewState({ type: MAP_VIEW, state: { note }, active: true });
  void ws.revealLeaf(leaf);
}

export function registerMap(plugin: GizmoPlugin): void {
  plugin.registerView(MAP_VIEW, (leaf) => new MapView(leaf, plugin));
  plugin.addCommand({ id: "open-map", name: "Open the automation map", callback: () => void openMap(plugin) });
  plugin.addCommand({ id: "save-map-canvas", name: "Save the automation map as a canvas", callback: () => void saveMapCanvas(plugin) });
  plugin.addCommand({
    id: "who-changes-note",
    name: "Which apps can change this note?",
    checkCallback: (checking) => {
      const file = plugin.app.workspace.getActiveFile() ?? plugin.app.workspace.getActiveViewOfType(MarkdownView)?.file;
      if (!file) return false;
      if (!checking) void openMap(plugin, file.path);
      return true;
    },
  });
}
