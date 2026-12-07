import { formatClock, minuteIn, toTime } from "../time.ts";
import { busy, heading, redraw } from "./common.ts";
import { ACTION_KEYS } from "../keys.ts";
import type { Row } from "../data.ts";
import type { Panel } from "../spec.ts";
import { localeDate } from "../format.ts";
import { rowFormula } from "../formula.ts";
import { RUNNING, isOpenRow } from "../sources/list.ts";
import type { PanelCtx, PanelHandle, SessionAct, ViewDef } from "./registry.ts";

/** A session left running longer than this is asked about, not timed on. */
const STALE_MS = 12 * 3_600_000;

/** What only a timer with minutes does, when it ends; a stopwatch's Stop sets its row. */
const COUNTDOWN_KEYS = ["append", "line", "notify", "open", "name", "template"] as const;

export const timer: ViewDef = {
  id: "timer",
  keys: [...ACTION_KEYS, "minutes", "label"],
  span: 1,
  // A stopwatch reads the list it saves to, where its session runs as an open row.
  implicitSource: (p) => (p.minutes !== undefined || p.target?.kind !== "list" ? undefined : p.target.at !== undefined ? p.save : p.target.name),
  validate(p) {
    if (p.minutes !== undefined) return p.minutes > 0 ? [] : ["minutes must be more than 0"];
    if (!p.save) return ["a timer without minutes needs save:, where it logs what it timed"];
    return [
      ...(p.target?.kind === "folder" ? ["a timer without minutes saves to a list or a kind, not a folder"] : []),
      ...COUNTDOWN_KEYS.filter((k) => p[k] !== undefined).map((k) => `"${k}" works on a timer with minutes`),
      ...(p.targetFields && Object.hasOwn(p.targetFields, RUNNING) ? [`a stopwatch keeps "${RUNNING}" on its session; give that field of ${p.save} another name`] : []),
    ];
  },
  examples: [
    { panel: { view: "timer", minutes: 25, append: "Daily", line: "- Focus {time}" } },
    { panel: { view: "timer", minutes: 0 }, errors: ["minutes must be more than 0"] },
    { panel: { view: "timer", title: "Practice", save: "practice" } },
    { panel: { view: "timer", save: "practice", row: { what: "piano", value: "{elapsed}" } } },
    { panel: { view: "timer" }, errors: ["a timer without minutes needs save:, where it logs what it timed"] },
    { panel: { view: "timer", save: "Sessions/" }, errors: ["a timer without minutes saves to a list or a kind, not a folder"] },
    { panel: { view: "timer", save: "practice", append: "Daily" }, errors: ['"append" works on a timer with minutes'] },
  ],
  mount: (el, p, ctx, key) => (p.minutes === undefined ? stopwatch(el, p, ctx) : redraw(el, () => {
    heading(el, p);
    const state = ctx.timer(key, p);
    const remaining = state.endsAt ? state.endsAt - Date.now() : state.remainingMs;
    const box = el.createDiv({ cls: "gz-timer" });
    box.createDiv({ cls: "gz-clock", text: formatClock(remaining), attr: { "data-gz-timer": key } });
    const row = box.createDiv({ cls: "gz-timer-actions" });
    const toggle = row.createEl("button", { cls: state.endsAt ? undefined : "mod-cta", text: state.endsAt ? "Pause" : "Start" });
    toggle.addEventListener("click", () => (state.endsAt ? ctx.pauseTimer(key) : ctx.startTimer(key, p)));
    row.createEl("button", { text: "Reset" }).addEventListener("click", () => ctx.resetTimer(key, p));
    if (p.label) box.createDiv({ cls: "gz-label", text: p.label });
  })),
};

/**
 * The session a stopwatch has running: of the rows of the list it saves to, the newest open one
 * whose fields hold what its `row` fixes, so two stopwatches saving to one list each find their own.
 */
export function openSession(p: Pick<Panel, "row">, rows: unknown): Row | undefined {
  if (!Array.isArray(rows)) return undefined;
  const fixed = Object.entries(p.row ?? {}).filter(([, v]) =>
    typeof v === "number" || typeof v === "boolean" || (typeof v === "string" && !v.includes("{") && rowFormula(v) === undefined));
  let found: Row | undefined;
  for (const r of rows as Row[]) {
    if (!isOpenRow(r) || fixed.some(([k, v]) => String(r[k]) !== String(v))) continue;
    if (!found || (toTime(r.at) ?? 0) >= (toTime(found.at) ?? 0)) found = r;
  }
  return found;
}

/** Time counted up: `4:07`, and past an hour `1:04:07`. */
function elapsedClock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor(s / 60) % 60;
  const ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

/** `Tue Nov 17, 21:30`: when a session left running started, as the add line says a time. */
function sinceText(t: number): string {
  const day = localeDate(t, "timer-weekday", { weekday: "short" }, "en-US");
  return `${day} ${localeDate(t, "timer-day", { month: "short", day: "numeric" }, "en-US")}, ${minuteIn(t).slice(11)}`;
}

/**
 * A timer without minutes counts up from Start. Its session is an open row in the list it saves to
 * (see startSession), not a state kept in memory, so it runs on in any tab and on any device, and
 * Stop logs the minutes on it. One left running more than 12 hours asks whether it still is. In the
 * past and in a what-if it has no button.
 */
function stopwatch(el: HTMLElement, p: Panel, ctx: PanelCtx): PanelHandle {
  let tick: number | undefined;
  const stopTicking = () => {
    window.clearInterval(tick);
    tick = undefined;
  };
  const draw = (rows: unknown) => {
    stopTicking();
    el.empty();
    heading(el, p);
    const open = openSession(p, rows);
    const since = open && toTime(open.at);
    const stale = since !== undefined && ctx.now.getTime() - since > STALE_MS;
    const box = el.createDiv({ cls: "gz-timer" });
    if (stale) box.createDiv({ cls: "gz-timer-stale", text: `Still running since ${sinceText(since)}?` });
    else {
      const clock = box.createDiv({ cls: "gz-clock", text: elapsedClock(since === undefined ? 0 : ctx.now.getTime() - since) });
      if (since !== undefined) tick = window.setInterval(() => { clock.textContent = elapsedClock(ctx.now.getTime() - since); }, 1000);
    }
    if (ctx.session && !ctx.readOnly && !ctx.whatIf) {
      const actions = box.createDiv({ cls: "gz-timer-actions" });
      const button = (act: SessionAct, text: string, cta: boolean) =>
        busy(actions.createEl("button", { cls: cta ? "mod-cta" : undefined, text }), () => ctx.session!(p, act, open));
      if (!open) button("start", "Start", true);
      else button("stop", "Stop", true);
      if (stale) button("discard", "Discard", false);
    }
    if (p.label) box.createDiv({ cls: "gz-label", text: p.label });
  };
  return { update: draw, destroy: stopTicking };
}
