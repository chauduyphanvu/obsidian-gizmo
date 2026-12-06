import { localeDate } from "../format.ts";
import { periodStart, shiftPeriod } from "../time.ts";

export interface TimeTick { at: number; label: string }

type Unit = "hour" | "day" | "month";
/** Steps from fine to coarse; day steps of 7 and 14 start on a Monday, month steps of 12 and up are years. */
const STEPS: readonly [Unit, number, number][] = [
  ["hour", 1, 3_600_000], ["hour", 2, 7_200_000], ["hour", 3, 10_800_000], ["hour", 6, 21_600_000], ["hour", 12, 43_200_000],
  ["day", 1, 86_400_000], ["day", 2, 172_800_000], ["day", 7, 604_800_000], ["day", 14, 1_209_600_000],
  ["month", 1, 2_419_200_000], ["month", 2, 4_838_400_000], ["month", 3, 7_257_600_000], ["month", 6, 14_515_200_000],
  ["month", 12, 31_536_000_000], ["month", 24, 63_072_000_000], ["month", 60, 157_680_000_000], ["month", 120, 315_360_000_000],
];

const AX_MD: Intl.DateTimeFormatOptions = { month: "short", day: "numeric" };
const AX_HM: Intl.DateTimeFormatOptions = { hour: "numeric", minute: "2-digit" };
const AX_MY: Intl.DateTimeFormatOptions = { month: "short", year: "numeric" };
const AX_M: Intl.DateTimeFormatOptions = { month: "short" };

/** The first tick on or before `t` for this step: a multiple of the step within its hour, month or year. */
function floorTo(t: number, unit: Unit, n: number): number {
  const d = new Date(t);
  if (unit === "hour") return new Date(d.getFullYear(), d.getMonth(), d.getDate(), Math.floor(d.getHours() / n) * n).getTime();
  if (unit === "day") return periodStart(t, n % 7 === 0 ? "week" : "day");
  if (n >= 12) return new Date(Math.floor(d.getFullYear() / (n / 12)) * (n / 12), 0, 1).getTime();
  return new Date(d.getFullYear(), Math.floor(d.getMonth() / n) * n, 1).getTime();
}

function advance(t: number, unit: Unit, n: number): number {
  if (unit === "day") return shiftPeriod(t, "day", n);
  if (unit === "month") return shiftPeriod(t, "month", n);
  const d = new Date(t);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours() + n).getTime();
}

function labelOf(t: number, unit: Unit, n: number, first: boolean): string {
  const d = new Date(t);
  if (unit === "hour") {
    return d.getHours() === 0 ? localeDate(d, "ax:md", AX_MD) : localeDate(d, "ax:hm", AX_HM);
  }
  if (unit === "day") return localeDate(d, "ax:md", AX_MD);
  if (n >= 12) return String(d.getFullYear());
  return first || d.getMonth() === 0 ? localeDate(d, "ax:my", AX_MY) : localeDate(d, "ax:m", AX_M);
}

/**
 * Ticks on a time axis from `from` to `to`: hours, days or months, the finest step that needs no
 * more than `max` of them.
 */
export function timeTicks(from: number, to: number, max: number): TimeTick[] {
  let ticks: number[] = [];
  let step = STEPS[0];
  const span = to - from;
  for (let si = 0; si < STEPS.length; si++) {
    step = STEPS[si];
    // Skip steps that are guaranteed to produce more than `max` ticks (with generous DST/month margin).
    if (si < STEPS.length - 1 && span > step[2] * (max + 2)) continue;
    ticks = [];
    for (let t = floorTo(from, step[0], step[1]); t <= to && ticks.length <= max; t = advance(t, step[0], step[1])) if (t >= from) ticks.push(t);
    if (ticks.length <= max) break;
  }
  return ticks.slice(0, max).map((at, i) => ({ at, label: labelOf(at, step[0], step[1], i === 0) }));
}
