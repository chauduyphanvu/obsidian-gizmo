import { Modal } from "obsidian";
import { beatsIn } from "./device.ts";
import { pluginFiles } from "./host.ts";
import type GizmoPlugin from "./main.ts";
import { vaultReport, type VaultItem } from "./vault-check.ts";

/** Check the vault's window: what needs a look, each item with Open where its fix is. It changes nothing. */
class VaultCheckModal extends Modal {
  private plugin: GizmoPlugin;

  constructor(plugin: GizmoPlugin) {
    super(plugin.app);
    this.plugin = plugin;
  }

  onOpen(): void {
    this.titleEl.setText("Check the vault");
    const el = this.contentEl.createDiv({ cls: "gizmo gz-vault-check" });
    const waiting = el.createDiv({ cls: "gz-muted", text: "Checking…" });
    void vaultItems(this.plugin).then((items) => {
      waiting.remove();
      const ul = el.createEl("ul", { cls: "gz-vault-items" });
      for (const item of items) {
        const li = ul.createEl("li");
        li.createSpan({ text: item.text });
        const open = item.open;
        if (!open) continue;
        li.createSpan({ cls: "gz-map-actions" }).createEl("button", { text: "Open" }).addEventListener("click", () => {
          this.close();
          void this.plugin.app.workspace.openLinkText(open, "", false);
        });
      }
    });
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

/** The check's items, as this device knows them: every device's last word, and what this device holds. */
async function vaultItems(plugin: GizmoPlugin): Promise<VaultItem[]> {
  const bg = plugin.background;
  if (!bg) return [{ text: "Gizmo's background service isn't running on this device, so there is nothing to check." }];
  const beats = plugin.beat?.beats.length ? plugin.beat.beats : await beatsIn(pluginFiles(plugin)).catch(() => []);
  return vaultReport(await bg.vaultFacts({ me: plugin.device.id, beats }));
}

/** Opens Check the vault. */
export function openVaultCheck(plugin: GizmoPlugin): void {
  new VaultCheckModal(plugin).open();
}

export function registerVaultCheck(plugin: GizmoPlugin): void {
  plugin.addCommand({ id: "check-vault", name: "Check the vault", callback: () => openVaultCheck(plugin) });
}
