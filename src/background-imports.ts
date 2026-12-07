import { storeOf } from "./actions.ts";
import type { Actor } from "./activity.ts";
import type { AppEntry, BackgroundEnv } from "./background.ts";
import type { Row } from "./data.ts";
import type { Host } from "./datalayer.ts";
import { textHash } from "./hash.ts";
import { fileRowIds, importable, importedText, runImport, type ImportMap, type Imported } from "./import.ts";
import { rowIdOf } from "./ledger-store.ts";
import type { KindSpec } from "./spec.ts";
import { basename } from "./store.ts";

/**
 * Reads files into kinds: one a person picks (the command), and every file in a folder a kind's
 * `import:` names, which the device running background work reads when the kind is indexed and
 * whenever the folder changes. Reading a file again adds nothing, so a folder is read whole each
 * time; only rows that weren't there are added, and only that is told. One import runs at a time.
 */
export class Imports {
  private env: BackgroundEnv;
  private granted: (entry: AppEntry) => boolean;
  private say: (message: string) => void;
  private queue: Promise<unknown> = Promise.resolve();
  /** What each folder's file that couldn't be read last said, so a folder read again doesn't tell it again. */
  private failed = new Map<string, string>();
  /** Hash of each folder file already imported for a given kind definition + map, to skip re-parsing unchanged files. */
  private done = new Map<string, string>();

  constructor(env: BackgroundEnv, host: { granted: (entry: AppEntry) => boolean; say: (message: string) => void }) {
    this.env = env;
    this.granted = host.granted;
    this.say = host.say;
  }

  /** The folder files that couldn't be read into a kind when last read, the way read with, and why, here where background work runs. */
  failures(): { kindPath: string; way: string; file: string; error: string }[] {
    return [...this.failed].map(([key, error]) => {
      const [kindPath, way, file] = key.split("\n");
      return { kindPath, way, file, error };
    });
  }

  /** The folders a kind reads files from, as the data layer names their changes. */
  static foldersOf(entry: AppEntry): string[] {
    return (entry.spec.kind?.imports ?? []).flatMap((m) => (m.folder === undefined ? [] : [m.folder]));
  }

  /** Reads every file in each folder the kind's maps name, here only where background work runs and the kind is allowed. */
  folders(entry: AppEntry): Promise<void> {
    const kind = entry.spec.kind;
    if (!kind || !this.env.runsBackground() || !this.granted(entry)) return Promise.resolve();
    entry.imported = true;
    return this.next(async () => {
      for (const map of kind.imports) {
        if (map.folder === undefined) continue;
        for (const path of (this.env.data.host.filesIn?.(map.folder) ?? []).filter(importable).sort()) {
          const key = `${entry.path}\n${map.name}\n${path}`;
          const text = await this.env.data.host.readFile(path).catch((e: Error) => ({ error: e.message }));
          if (typeof text !== "string") {
            if (this.failed.get(key) !== text.error) this.say(`${entry.name}: couldn't import ${basename(path)}: ${text.error}`);
            this.failed.set(key, text.error);
            continue;
          }
          const sig = `${entry.definition.length}:${textHash(entry.definition)}:${textHash(text)}`;
          if (this.done.get(key) === sig) continue;
          const read = await this.readText(entry, map, path, text, "import").catch((e: Error) => ({ error: e.message }));
          // A file none of whose lines can be read fails as one that can't be parsed does, so it is told and checked.
          const r = "error" in read || read.added || read.there || read.gone || !read.skipped.length ? read
            : { error: `no row could be read (${read.skipped[0]}${read.skipped.length > 1 ? ", …" : ""})` };
          if ("error" in r) {
            if (this.failed.get(key) !== r.error) this.say(`${entry.name}: couldn't import ${basename(path)}: ${r.error}`);
            this.failed.set(key, r.error);
            continue;
          }
          this.failed.delete(key);
          this.done.set(key, sig);
          if (r.added || r.skipped.length) this.say(importedText(r, entry.name, basename(path)));
        }
      }
    });
  }

  /** Reads one file into a kind under the map called `name`, as a person asked. */
  file(entry: AppEntry, name: string, path: string, actor: Actor): Promise<Imported | { error: string }> {
    const map = entry.spec.kind?.imports.find((m) => m.name === name);
    if (!map) return Promise.resolve({ error: `${entry.name} has no import called ${name}` });
    return this.next(() => this.read(entry, map, path, actor).catch((e: Error) => ({ error: e.message })));
  }

  private async read(entry: AppEntry, map: ImportMap, path: string, actor: Actor): Promise<Imported> {
    const text = await this.env.data.host.readFile(path);
    return this.readText(entry, map, path, text, actor);
  }

  private readText(entry: AppEntry, map: ImportMap, path: string, text: string, actor: Actor): Promise<Imported> {
    const kind = entry.spec.kind!;
    const deps = this.env.actionDeps(entry.path, entry.dataPath, actor);
    return runImport({ store: storeOf(deps), now: () => this.env.now(), log: (what, changes) => deps.log?.(what, changes) }, kind, map, { path, text });
  }

  private next<T>(run: () => Promise<T>): Promise<T> {
    const done = this.queue.then(run, run);
    this.queue = done.catch(() => undefined);
    return done;
  }
}

/**
 * The files in a kind's import folders that hold rows the kind doesn't have (nor had and lost to an
 * undo): what waits there while the kind isn't allowed to read them.
 */
export async function unreadFiles(
  kind: KindSpec, state: { lists: Map<string, { rows: Row[] }>; gone(list: string, id: string): boolean }, host: Pick<Host, "filesIn" | "readFile">, now: Date,
): Promise<string[]> {
  const has = new Set((state.lists.get(kind.name)?.rows ?? []).map(rowIdOf));
  const known = (id: string) => has.has(id) || state.gone(kind.name, id);
  const files: string[] = [];
  for (const map of kind.imports) {
    for (const path of map.folder === undefined ? [] : (host.filesIn?.(map.folder) ?? []).filter(importable)) {
      const text = await host.readFile(path).catch(() => "");
      if (fileRowIds(kind, map, { path, text }, now).some((r) => !known(r.id) && !(r.was && known(r.was)))) files.push(path);
    }
  }
  return files;
}
