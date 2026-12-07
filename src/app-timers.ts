import type { Row } from "./data.ts";
import type { Panel } from "./spec.ts";
import type { SessionAct, TimerState } from "./views/registry.ts";
import { formatClock } from "./time.ts";
import { discardSession, startSession, stopSession, type ActionDeps } from "./actions.ts";

/** What an app's timers need of it. */
export interface TimerSite {
  /** The drawn panel a timer belongs to, by the panel's key. */
  panel(key: string): { el: HTMLElement; p: Panel } | undefined;
  notify(message: string): void;
  runActions(p: Panel, row: Row): Promise<unknown>;
  redraw(key: string): void;
  /** What a stopwatch's session writes with: the app's lists and kinds, each write kept in the activity log. */
  deps(): ActionDeps;
  /** Says what a session's write did under its panel, with Undo when the log kept it. */
  said(p: Panel, text: string, entry: string | undefined): void;
}

/**
 * An app's countdown timers, by panel key. Their states are kept in the app's memory; one tick a
 * second serves them all, running only while one counts down. A stopwatch keeps nothing here.
 */
export class Timers {
  private states: Map<string, TimerState>;
  private site: TimerSite;
  private tickHandle: number | undefined;

  constructor(states: Map<string, TimerState>, site: TimerSite) {
    this.states = states;
    this.site = site;
  }

  state(key: string, p: Panel): TimerState {
    let s = this.states.get(key);
    if (!s) this.states.set(key, (s = { remainingMs: p.minutes! * 60_000 }));
    return s;
  }

  start(key: string, p: Panel): void {
    const s = this.state(key, p);
    s.endsAt = Date.now() + s.remainingMs;
    this.startTicking();
  }

  pause(key: string): void {
    const s = this.states.get(key);
    if (s?.endsAt) { s.remainingMs = s.endsAt - Date.now(); s.endsAt = undefined; }
  }

  reset(key: string, p: Panel): void {
    this.states.set(key, { remainingMs: p.minutes! * 60_000 });
  }

  /** Timers kept in memory from an earlier drawing of this app go on counting. */
  resume(): void {
    if ([...this.states.values()].some((s) => s.endsAt)) this.startTicking();
  }

  /** A panel that is gone takes its timer with it. */
  forget(key: string): void {
    this.states.delete(key);
  }

  /**
   * Starts, stops or discards a stopwatch's session, which is an open row in the list it saves to
   * (see startSession) rather than a state kept here, and says what it did under the panel.
   */
  async session(p: Panel, act: SessionAct, open?: Row): Promise<void> {
    const deps = this.site.deps();
    if (act === "start") {
      const r = await startSession(p, deps);
      if (r.ok) this.site.said(p, "Started the timer", await r.logged);
    } else if (act === "stop") {
      const r = await stopSession(p, open!, deps);
      if (r.ok) this.site.said(p, `Logged ${r.minutes} ${r.minutes === 1 ? "minute" : "minutes"}`, await r.logged);
    } else {
      const r = await discardSession(p, open!, deps);
      if (r.ok) this.site.said(p, "Discarded the session", await r.logged);
    }
  }

  stop(): void {
    if (this.tickHandle) window.clearInterval(this.tickHandle);
    this.tickHandle = undefined;
  }

  private startTicking(): void {
    this.tickHandle ??= window.setInterval(() => this.tick(), 1000);
  }

  private tick(): void {
    let running = false;
    for (const [key, s] of this.states) {
      if (!s.endsAt) continue;
      const left = s.endsAt - Date.now();
      const m = this.site.panel(key);
      const clock = m?.el.querySelector(`[data-gz-timer="${key}"]`);
      if (clock) clock.textContent = formatClock(left);
      if (left > 0) { running = true; continue; }
      this.states.set(key, { remainingMs: (m?.p.minutes ?? 0) * 60_000 });
      this.site.notify(`${m?.p.title ?? "Timer"} finished`);
      if (m) void this.site.runActions(m.p, { minutes: m.p.minutes }).then(() => this.site.redraw(key));
    }
    if (!running) this.stop();
  }
}
