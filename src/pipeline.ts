import { compareGroups, comparesGroups, widenForCompare } from "./compare.ts";
import { compilePath, compileWhere, sortKey, sortRows } from "./data.ts";
import { compileCompute, computesRowByRow } from "./formula.ts";
import { fieldsTotalled, groupRows, rowsFromArrays, rowsFromEqualArrays } from "./group.ts";
import type { Panel } from "./spec.ts";
import { viewDef } from "./views/registry.ts";

/**
 * The keys that turn a source's data into what a panel draws; a chained block is one such stage.
 * The panel's own stage holds its view too: a table or bar compares its groups, not its rows.
 */
export type PipelineKeys = Pick<Panel, "pick" | "compute" | "vars" | "where" | "compare" | "sort" | "limit" | "group" | "per" | "agg" | "of" | "y" | "columns"> & Partial<Pick<Panel, "view">>;

type PanelPipeline = PipelineKeys & Pick<Panel, "upstream"> & Partial<Pick<Panel, "view">>;

/** A step of a stage that can change how many rows there are. */
export type StepName = "pick" | "compute" | "where" | "group" | "limit";

/** What one step of a panel's stages had to work on and what came out, when its steps are traced. */
export interface TracedStep {
  /** Which stage it is a step of: 0 is the first block's, the last the panel's own. */
  stage: number;
  step: StepName;
  /** The keys of that stage, as checked. */
  keys: PipelineKeys;
  before: unknown;
  after: unknown;
}

/** What a panel's source gave, and each step its stages took over it, in order. */
export interface Trace {
  input: unknown;
  steps: TracedStep[];
}

/** Told each step as it is taken; gives back what comes out of it. */
type Seen = (step: StepName, before: unknown, after: unknown) => unknown;

const untraced: Seen = (_step, _before, after) => after;

/** The stages of the blocks above the one the panel names, root first, then its own keys with what its view fixes. */
function stagesOf(p: PanelPipeline): PipelineKeys[] {
  return [...(p.upstream ?? []), { ...p, ...(p.view ? viewDef(p.view)?.pipeline : undefined) }];
}

/**
 * A panel's data steps as one function, with its conditions parsed up front: the stages of the
 * blocks above the one it names, root first, then its own keys.
 */
export function compilePipeline(p: PanelPipeline, now: Date): (input: unknown) => unknown {
  const stages = stagesOf(p).map((s) => compileStage(s, now));
  return (input) => stages.reduce((data, run) => run(data), input);
}

/**
 * The same steps as compilePipeline, run once over `input`, telling what each step had and kept,
 * to explain a panel that shows nothing.
 */
export function tracePipeline(p: PanelPipeline, now: Date, input: unknown): Trace {
  const steps: TracedStep[] = [];
  stagesOf(p).reduce((data, keys, stage) => compileStage(keys, now)(data, (step, before, after) => {
    steps.push({ stage, step, keys, before, after });
    return after;
  }), input);
  return { input, steps };
}

interface KeyedItem {
  row: unknown;
  key: number | string;
  idx: number;
}

/** Returns `a` worse than `b` in sort order (so max-heap root is the element to evict). */
function worseThan(a: KeyedItem, b: KeyedItem, desc: boolean): boolean {
  const cmp = a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  const ord = desc ? -cmp : cmp;
  return ord !== 0 ? ord > 0 : a.idx > b.idx;
}

/** Selects the first `k` rows of `sortRows(rows, sort)` in O(N log K) with identical stability. */
function topKRows(rows: unknown[], sort: string, k: number): unknown[] {
  const desc = sort.startsWith("-");
  const get = compilePath(desc ? sort.slice(1) : sort);
  const heap: KeyedItem[] = [];
  for (let i = 0; i < rows.length; i++) {
    const item: KeyedItem = { row: rows[i], key: sortKey(get(rows[i])), idx: i };
    if (heap.length < k) {
      heap.push(item);
      let c = heap.length - 1;
      while (c > 0) {
        const p = (c - 1) >> 1;
        if (worseThan(heap[c], heap[p], desc)) {
          const tmp = heap[p]; heap[p] = heap[c]; heap[c] = tmp;
          c = p;
        } else break;
      }
    } else if (worseThan(heap[0], item, desc)) {
      heap[0] = item;
      let p = 0;
      for (;;) {
        const l = (p << 1) + 1, r = l + 1;
        let worst = p;
        if (l < k && worseThan(heap[l], heap[worst], desc)) worst = l;
        if (r < k && worseThan(heap[r], heap[worst], desc)) worst = r;
        if (worst === p) break;
        const tmp = heap[p]; heap[p] = heap[worst]; heap[worst] = tmp;
        p = worst;
      }
    }
  }
  heap.sort((a, b) => {
    const cmp = a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
    const ord = desc ? -cmp : cmp;
    return ord !== 0 ? ord : a.idx - b.idx;
  });
  return heap.map((x) => x.row);
}

/**
 * One stage: pick → (parallel arrays to rows, when computing or grouping) → compute → where →
 * group → sort → limit. A streak counts raw rows, so it skips grouping. `seen` is told each step
 * that can change the rows; the pick's includes making rows of a source's parallel lists.
 */
function compileStage(p: PipelineKeys, now: Date): (input: unknown, seen?: Seen) => unknown {
  const compute = p.compute ? compileCompute(p.compute, p.vars ?? {}, now) : undefined;
  const where = p.where && widenForCompare(p.where, p.compare, now);
  const keep = where ? compileWhere(where, now) : undefined;
  const rowByRow = !!compute && computesRowByRow(p.compute!);
  const computeNames = p.compute ? Object.keys(p.compute) : [];
  // The rows `where` drops needn't be computed when it reads no computed column and each row is
  // computed from itself alone; the rows kept come out the same.
  const keepFirst = rowByRow && !!where && !Object.keys(where).some((path) => (
    computeNames.some((name) => path === name || path.startsWith(`${name}.`))
  ));
  const grouping = !!p.group && p.agg !== "streak";
  const pickGet = p.pick ? compilePath(p.pick) : undefined;
  return (input, seen = untraced) => {
    let data = pickGet ? pickGet(input) : input;
    if (compute && !Array.isArray(data)) data = rowsFromEqualArrays(data) ?? data;
    if (p.group && !Array.isArray(data)) data = rowsFromArrays(data, [p.group, ...fieldsTotalled(p)]) ?? data;
    data = seen("pick", input, data);
    if (keepFirst && Array.isArray(data)) data = seen("where", data, data.filter(keep!));
    if (compute) {
      if (seen === untraced && p.limit && !grouping && !p.sort && (!keep || keepFirst) && rowByRow && Array.isArray(data) && data.length > p.limit) {
        return compute(data.slice(0, p.limit));
      }
      data = seen("compute", data, compute(data));
    }
    if (!Array.isArray(data)) return data;
    if (keep && !keepFirst) data = seen("where", data, data.filter(keep));
    // A compare panel's rows hold both windows: each is grouped on its own, then joined by group.
    if (grouping) data = seen("group", data, (comparesGroups(p) ? compareGroups : groupRows)(data as unknown[], p, now));
    const arr = data as unknown[];
    if (p.sort && p.limit && seen === untraced && p.limit > 0 && p.limit < (arr.length >>> 2)) {
      return topKRows(arr, p.sort, p.limit);
    }
    const sorted = sortRows(arr, p.sort);
    return p.limit ? seen("limit", sorted, sorted.slice(0, p.limit)) : sorted;
  };
}
