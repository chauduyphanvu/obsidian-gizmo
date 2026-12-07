/**
 * Settings…: a window with a field for each value an app's keys read from its own note (see
 * app-settings.ts), so a limit or a target is changed without typing YAML, on a phone too.
 */
import { Modal, Setting, type App } from "obsidian";
import { settingKey, settingsChanges, type NoteValue, type SettingsChanges } from "./app-settings.ts";
import { listed } from "./text.ts";

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Where a value is used, as its field says it: the first few places, and how many more. */
function usedBy(v: NoteValue): string {
  const shown = v.uses.length > 4 ? [...v.uses.slice(0, 3), `${v.uses.length - 3} more`] : v.uses;
  const where = shown.length ? `Used by ${listed(shown)}.` : "";
  return v.value === undefined ? `Missing from the note. ${where}`.trim() : where;
}

/** Settings…: a field for each value the app reads from its own note; Save writes those changed, as one change. */
export class SettingsModal extends Modal {
  private name: string;
  private values: NoteValue[];
  private save: (changes: SettingsChanges) => Promise<void>;

  constructor(app: App, name: string, values: NoteValue[], save: (changes: SettingsChanges) => Promise<void>) {
    super(app);
    this.name = name;
    this.values = values;
    this.save = save;
  }

  onOpen(): void {
    this.titleEl.setText(`${this.name} settings`);
    const el = this.contentEl.createDiv({ cls: "gizmo gz-settings" });
    const typed: Record<string, string | boolean> = {};
    const done = () => {
      const changes = settingsChanges(this.values, typed);
      this.close();
      void this.save(changes);
    };
    const inputs: HTMLInputElement[] = [];
    for (const v of this.values) {
      const setting = new Setting(el).setName(v.name).setDesc(usedBy(v));
      if (typeof v.value === "boolean") {
        setting.addToggle((t) => t.setValue(v.value === true).onChange((on) => { typed[settingKey(v)] = on; }));
        continue;
      }
      setting.addText((t) => {
        if (typeof v.value === "number") {
          t.inputEl.type = "number";
          t.inputEl.step = "any";
        } else if (typeof v.value === "string" && DATE.test(v.value)) t.inputEl.type = "date";
        t.setValue(v.value === undefined ? "" : String(v.value));
        t.onChange((text) => { typed[settingKey(v)] = text; });
        t.inputEl.addEventListener("keydown", (e) => {
          if (e.key !== "Enter" || e.isComposing) return;
          e.preventDefault();
          done();
        });
        inputs.push(t.inputEl);
      });
    }
    const row = el.createDiv({ cls: "modal-button-container" });
    row.createEl("button", { text: "Cancel" }).addEventListener("click", () => this.close());
    row.createEl("button", { cls: "mod-cta", text: "Save" }).addEventListener("click", done);
    inputs[0]?.focus();
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
