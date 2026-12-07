import type { Ask } from "./asks.ts";
import type { AppState, VaultMap } from "./map.ts";

/** One app in the Gizmo sidebar: where it stands, how many asks wait on it, and its latest change. */
export interface SidebarApp {
  path: string;
  name: string;
  state: AppState;
  /** What the state says beside its name; empty when it is allowed and running. */
  stateText: string;
  asks: number;
  last?: { at: number; what: string };
  /** The app's headline as its own tab last showed it, or a stopwatch running in it, in place of its latest change. */
  headline?: string;
  /** How many rows came since the person last looked at it here (see Since.count); absent when none. */
  arrived?: number;
}

export interface SidebarModel {
  apps: SidebarApp[];
  /** Every ask, as Next has them, oldest due first. */
  asks: Ask[];
}

const STATE_TEXT: Record<AppState, string> = {
  allowed: "",
  "not-opened": "needs OK",
  paused: "paused",
  revoked: "revoked",
  blocked: "blocked",
  broken: "needs a fix",
};

/** `Practice · running 0:42`: a stopwatch's session, by its panel's name, in hours and minutes since it started. */
export function runningText(name: string, since: number, now: number): string {
  const m = Math.max(0, Math.floor((now - since) / 60_000));
  return `${name} · running ${Math.floor(m / 60)}:${String(m % 60).padStart(2, "0")}`;
}

/**
 * The sidebar from the vault's map (see buildMap), Next's asks, the headlines open apps told and the
 * rows that came into each since the person last looked: apps in name order, each with the asks
 * that name it. A stopwatch running in an app (`running`, as runningText says it) takes the place
 * of its headline.
 */
export function sidebarModel(map: VaultMap, asks: readonly Ask[], headlines: ReadonlyMap<string, string> = new Map(), arrived: ReadonlyMap<string, number> = new Map(), running: ReadonlyMap<string, string> = new Map()): SidebarModel {
  const waiting = new Map<string, number>();
  for (const a of asks) waiting.set(a.path, (waiting.get(a.path) ?? 0) + 1);
  return {
    apps: map.apps.map((a) => ({
      path: a.path,
      name: a.name,
      state: a.state,
      stateText: STATE_TEXT[a.state],
      asks: waiting.get(a.path) ?? 0,
      ...(a.last && { last: { at: a.last.at, what: a.last.what } }),
      ...((running.has(a.path) || headlines.has(a.path)) && a.state === "allowed" && { headline: running.get(a.path) ?? headlines.get(a.path) }),
      ...(arrived.get(a.path) && a.state === "allowed" && { arrived: arrived.get(a.path) }),
    })),
    asks: [...asks],
  };
}
