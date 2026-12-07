/**
 * Check the vault: what Gizmo keeps that needs a look, as plain items, each with the note to open
 * where its fix is. Worked out from what the asking device knows (see Background.vaultFacts);
 * Obsidian and gizmod both say it from here. Nothing is fixed from it.
 */
import { whenText } from "./alert-status.ts";
import { UNSEEN_MS, runnerOf, type Beat } from "./device.ts";
import { basename } from "./store.ts";
import { plural } from "./text.ts";
import { DAY } from "./time.ts";

/** Past this, a device's logs are said to stay after it. */
const QUIET_MS = 30 * DAY;

/** What Check the vault looks at, as the asking device knows it. */
export interface VaultFacts {
  now: number;
  /** The asking device's id. */
  me: string;
  beats: readonly Beat[];
  /** Log files with lines that aren't events, which are left out. */
  unreadable: { dataPath: string; file: string; bad: number }[];
  /** Each device's log files across the data notes: how many, in how many notes, and its newest event (ms). */
  logs: { device: string; files: number; notes: number; newest: number }[];
  /** Apps whose data note was edited by hand since its snapshot, waiting for Import. */
  handEdited: { app: string; path: string }[];
  /** Apps whose data note a sync copied. */
  copies: { app: string; path: string; copies: string[] }[];
  /** Kinds not allowed while files in their import folders hold rows they lack. */
  unread: { kind: string; path: string; files: string[] }[];
  /** Folder files a kind couldn't import, and why: known only where background work runs. */
  failures?: { kind: string; path: string; file: string; error: string }[];
  /** Shared kinds with rows waiting to be sent. */
  toSend: { kind: string; path: string; rows: number }[];
}

/** One line of the check: what it found, and the note to open where its fix is. */
export interface VaultItem {
  text: string;
  open?: string;
}

const dayText = (t: number) => new Date(t).toLocaleDateString("en-US", { month: "short", day: "numeric" });

/** The check as lines: first who runs background work, then each thing to look at, or that everything looks fine. */
export function vaultReport(f: VaultFacts): VaultItem[] {
  const now = new Date(f.now);
  const runner = runnerOf(f.beats, f.now);
  const out: VaultItem[] = [];
  let found = 0;
  const add = (item: VaultItem) => {
    out.push(item);
    found++;
  };
  if (runner) out.push({ text: `Background work runs on ${runner.name}${runner.id === f.me ? " (this device)" : ""}, last heard from ${whenText(runner.seen, now)}.` });
  else {
    const last = [...f.beats].sort((a, b) => b.seen - a.seen)[0];
    add({ text: last ? `No device runs background work now: the last heard from was ${last.name}, ${whenText(last.seen, now)}.` : "No device runs background work now." });
  }
  for (const u of f.unreadable) add({ text: `${plural(u.bad, "line")} in ${u.file} can't be read; Gizmo leaves ${u.bad === 1 ? "it" : "them"} out.`, open: u.dataPath });
  for (const l of f.logs) {
    const beat = f.beats.find((b) => b.id === l.device);
    const heard = Math.max(beat?.seen ?? 0, l.newest);
    if (l.device === f.me || f.now - heard < QUIET_MS || (beat && f.now - beat.seen < UNSEEN_MS)) continue;
    add({ text: `${beat?.name ?? l.device}, last heard from ${dayText(heard)}, still has ${plural(l.files, "log file")} in ${plural(l.notes, "data note")}.` });
  }
  for (const h of f.handEdited) add({ text: `${h.app}'s data note was edited by hand: open ${h.app} and select Import the edit or Discard.`, open: h.path });
  for (const c of f.copies) {
    const one = c.copies.length === 1;
    add({ text: `A sync made ${one ? "a copy" : `${c.copies.length} copies`} of ${c.app}'s data note: open ${c.app} to see what ${one ? "it holds" : "they hold"}.`, open: c.path });
  }
  for (const u of f.unread) {
    const where = [...new Set(u.files.map((p) => p.slice(0, p.lastIndexOf("/"))))].join(" and ");
    const waits = u.files.length === 1 ? `${basename(u.files[0])} waits` : `${u.files.length} files wait`;
    add({ text: `${u.kind} isn't allowed, and ${waits} in ${where}: open ${u.kind} and select Allow.`, open: u.path });
  }
  for (const x of f.failures ?? []) add({ text: `${x.kind} couldn't import ${x.file}: ${x.error}.`, open: x.path });
  for (const s of f.toSend) add({ text: `${s.kind} has ${plural(s.rows, "row")} waiting to be sent.`, open: s.path });
  if (!found) out.push({ text: "Everything looks fine." });
  return out;
}
