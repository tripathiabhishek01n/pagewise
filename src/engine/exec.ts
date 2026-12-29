// Copyright (c) 2026 Abhishek Tripathi. MIT License.
import { compile, compileTest } from './compile.ts';
import type { Evaluate } from './compile.ts';
import { integer } from './functions.ts';
import type { AggregateSpec, Plan, RegRange } from './plan.ts';
import type { Cursor } from './storage/btree.ts';
import { afterNulls, afterPrefix, decodeKey, encodeKey, trailingRowid } from './storage/keycodec.ts';
import { IoSink } from './storage/pager.ts';
import { compareValues, rowKey } from './values.ts';
import type { Row, Value } from './values.ts';

/** What one operator actually did, compared with the planner's estimate in EXPLAIN. */
export interface Actual {
  rows: number;
  loops: number;
  io: IoSink;
}

/**
 * A pull-based operator. `next` moves to the next row, leaving its columns in
 * the shared registers, and returns false at the end. Rows stream one at a time;
 * only sorts, aggregates and the build side of a join hold rows in memory.
 */
export abstract class Operator implements Actual {
  rows = 0;
  loops = 0;
  readonly io = new IoSink();
  protected readonly regs: Row;

  constructor(regs: Row) {
    this.regs = regs;
  }

  open(): void {
    this.loops++;
    this.start();
  }

  next(): boolean {
    if (!this.advance()) return false;
    this.rows++;
    return true;
  }

  protected abstract start(): void;
  protected abstract advance(): boolean;
}

/** Builds the operator tree and records which operator runs which plan node. */
export function build(plan: Plan, regs: Row, actuals: Map<Plan, Actual>): Operator {
  const go = (p: Plan): Operator => build(p, regs, actuals);
  const op = ((): Operator => {
    switch (plan.k) {
      case 'values':
        return new SingleRow(regs);
      case 'tableScan':
        return new TableScan(plan, regs);
      case 'indexScan':
        return new IndexScan(plan, regs);
      case 'materialize':
        return new Materialize(go(plan.input), plan.regs, regs);
      case 'nestedLoop':
        return new NestedLoop(go(plan.left), go(plan.right), plan, regs);
      case 'hashJoin':
        return new HashJoin(go(plan.build), go(plan.probe), plan, regs);
      case 'filter':
        return new Filter(go(plan.input), plan, regs);
      case 'aggregate':
        return new Aggregate(go(plan.input), plan, regs);
      case 'project':
        return new Project(go(plan.input), plan, regs);
      case 'distinct':
        return new Distinct(go(plan.input), plan.regs, regs);
      case 'sort':
        return new Sort(go(plan.input), plan, regs);
      case 'limit':
        return new Limit(go(plan.input), plan.limit, plan.offset, regs);
    }
  })();
  actuals.set(plan, op);
  return op;
}

type PlanOf<K extends Plan['k']> = Extract<Plan, { k: K }>;
type Test = (regs: Row) => boolean;

class SingleRow extends Operator {
  #done = false;

  protected start(): void {
    this.#done = false;
  }

  protected advance(): boolean {
    if (this.#done) return false;
    this.#done = true;
    return true;
  }
}

class TableScan extends Operator {
  readonly #plan: PlanOf<'tableScan'>;
  readonly #test: Test | null;
  #cursor: Cursor | null = null;

  constructor(plan: PlanOf<'tableScan'>, regs: Row) {
    super(regs);
    this.#plan = plan;
    this.#test = compileTest(plan.filter);
  }

  protected start(): void {
    this.#cursor = this.#plan.table.records.scan(null, null, false, this.io);
  }

  protected advance(): boolean {
    const { table, base, needed, rowidReg } = this.#plan;
    const cursor = this.#cursor;
    while (cursor?.next()) {
      table.read(cursor.key, cursor.value, this.regs, base, needed, this.io);
      if (this.#test && !this.#test(this.regs)) continue;
      if (rowidReg !== null) this.regs[rowidReg] = trailingRowid(cursor.key);
      return true;
    }
    return false;
  }
}

class IndexScan extends Operator {
  readonly #plan: PlanOf<'indexScan'>;
  readonly #test: Test | null;
  readonly #equal: Evaluate[];
  readonly #low: Evaluate | null;
  readonly #high: Evaluate | null;
  #cursor: Cursor | null = null;

  constructor(plan: PlanOf<'indexScan'>, regs: Row) {
    super(regs);
    this.#plan = plan;
    this.#test = compileTest(plan.filter);
    this.#equal = plan.equal.map(compile);
    this.#low = plan.low && compile(plan.low.e);
    this.#high = plan.high && compile(plan.high.e);
  }

  /** Turns the current bound values into a key range. Comparing with NULL matches nothing. */
  protected start(): void {
    this.#cursor = null;
    const { plan, regs } = { plan: this.#plan, regs: this.regs };
    const equal = this.#equal.map((f) => f(regs));
    if (equal.includes(null)) return;
    const prefix = encodeKey(equal);
    let from: Uint8Array | null = prefix.length ? prefix : null;
    let to: Uint8Array | null = prefix.length ? afterPrefix(prefix) : null;
    if (this.#low) {
      const v = this.#low(regs);
      if (v === null) return;
      const key = encodeKey([...equal, v]);
      from = plan.low?.inclusive ? key : afterPrefix(key);
    } else if (this.#high) {
      from = afterNulls(prefix);
    }
    if (this.#high) {
      const v = this.#high(regs);
      if (v === null) return;
      const key = encodeKey([...equal, v]);
      to = plan.high?.inclusive ? afterPrefix(key) : key;
    }
    const tree = plan.index ? plan.index.tree : plan.table.records.tree;
    this.#cursor = tree.scan(from, to, plan.reverse, this.io);
  }

  protected advance(): boolean {
    const { table, index, base, needed, covering, rowidReg } = this.#plan;
    const cursor = this.#cursor;
    while (cursor?.next()) {
      const rowid = trailingRowid(cursor.key);
      if (index === null) {
        table.read(cursor.key, cursor.value, this.regs, base, needed, this.io);
      } else if (covering) {
        const values = decodeKey(cursor.key);
        index.columns.forEach((c, i) => (this.regs[base + c] = values[i]));
        if (table.rowidColumn >= 0) this.regs[base + table.rowidColumn] = rowid;
      } else if (!table.fetch(rowid, this.regs, base, needed, this.io)) {
        throw new Error(`Index ${index.name} points at row ${rowid}, which does not exist.`);
      }
      if (this.#test && !this.#test(this.regs)) continue;
      if (rowidReg !== null) this.regs[rowidReg] = rowid;
      return true;
    }
    return false;
  }
}

function save(regs: Row, ranges: readonly RegRange[]): Row {
  const out: Row = [];
  for (const { start, count } of ranges) for (let i = 0; i < count; i++) out.push(regs[start + i]);
  return out;
}

function restore(regs: Row, ranges: readonly RegRange[], row: Row | null): void {
  let at = 0;
  for (const { start, count } of ranges) for (let i = 0; i < count; i++) regs[start + i] = row ? row[at++] : null;
}

/** Keeps its input's rows so that they can be replayed without reading the pages again. */
class Materialize extends Operator {
  readonly #input: Operator;
  readonly #ranges: RegRange[];
  #saved: Row[] | null = null;
  #at = 0;

  constructor(input: Operator, ranges: RegRange[], regs: Row) {
    super(regs);
    this.#input = input;
    this.#ranges = ranges;
  }

  protected start(): void {
    this.#at = 0;
    if (this.#saved) return;
    this.#saved = [];
    this.#input.open();
    while (this.#input.next()) this.#saved.push(save(this.regs, this.#ranges));
  }

  protected advance(): boolean {
    if (!this.#saved || this.#at >= this.#saved.length) return false;
    restore(this.regs, this.#ranges, this.#saved[this.#at++]);
    return true;
  }
}

class NestedLoop extends Operator {
  readonly #left: Operator;
  readonly #right: Operator;
  readonly #outer: boolean;
  readonly #on: Test | null;
  readonly #rightRegs: RegRange[];
  #active = false;
  #matched = false;

  constructor(left: Operator, right: Operator, plan: PlanOf<'nestedLoop'>, regs: Row) {
    super(regs);
    this.#left = left;
    this.#right = right;
    this.#outer = plan.join === 'left';
    this.#on = compileTest(plan.on);
    this.#rightRegs = plan.rightRegs;
  }

  protected start(): void {
    this.#active = false;
    this.#left.open();
  }

  protected advance(): boolean {
    for (;;) {
      if (!this.#active) {
        if (!this.#left.next()) return false;
        this.#active = true;
        this.#matched = false;
        this.#right.open();
      }
      while (this.#right.next()) {
        if (this.#on && !this.#on(this.regs)) continue;
        this.#matched = true;
        return true;
      }
      this.#active = false;
      if (this.#outer && !this.#matched) {
        restore(this.regs, this.#rightRegs, null);
        return true;
      }
    }
  }
}

class HashJoin extends Operator {
  readonly #build: Operator;
  readonly #probe: Operator;
  readonly #outer: boolean;
  readonly #buildKeys: Evaluate[];
  readonly #probeKeys: Evaluate[];
  readonly #residual: Test | null;
  readonly #ranges: RegRange[];
  #table = new Map<Value, Row[]>();
  #bucket: Row[] | null = null;
  #at = 0;
  #matched = false;

  constructor(buildSide: Operator, probe: Operator, plan: PlanOf<'hashJoin'>, regs: Row) {
    super(regs);
    this.#build = buildSide;
    this.#probe = probe;
    this.#outer = plan.join === 'left';
    this.#buildKeys = plan.buildKeys.map(compile);
    this.#probeKeys = plan.probeKeys.map(compile);
    this.#residual = compileTest(plan.residual);
    this.#ranges = plan.buildRegs;
  }

  /** NULL never equals anything, so a key containing one joins nothing. */
  #key(parts: Evaluate[]): Value {
    if (parts.length === 1) return parts[0](this.regs);
    const values = parts.map((f) => f(this.regs));
    return values.includes(null) ? null : rowKey(values);
  }

  protected start(): void {
    this.#table = new Map();
    this.#bucket = null;
    this.#build.open();
    while (this.#build.next()) {
      const key = this.#key(this.#buildKeys);
      if (key === null) continue;
      const row = save(this.regs, this.#ranges);
      const bucket = this.#table.get(key);
      if (bucket) bucket.push(row);
      else this.#table.set(key, [row]);
    }
    this.#probe.open();
  }

  protected advance(): boolean {
    for (;;) {
      if (!this.#bucket) {
        if (!this.#probe.next()) return false;
        const key = this.#key(this.#probeKeys);
        this.#bucket = (key === null ? undefined : this.#table.get(key)) ?? [];
        this.#at = 0;
        this.#matched = false;
      }
      while (this.#at < this.#bucket.length) {
        restore(this.regs, this.#ranges, this.#bucket[this.#at++]);
        if (this.#residual && !this.#residual(this.regs)) continue;
        this.#matched = true;
        return true;
      }
      this.#bucket = null;
      if (this.#outer && !this.#matched) {
        restore(this.regs, this.#ranges, null);
        return true;
      }
    }
  }
}

class Filter extends Operator {
  readonly #input: Operator;
  readonly #test: Test | null;

  constructor(input: Operator, plan: PlanOf<'filter'>, regs: Row) {
    super(regs);
    this.#input = input;
    this.#test = compileTest(plan.conditions);
  }

  protected start(): void {
    this.#input.open();
  }

  protected advance(): boolean {
    while (this.#input.next()) if (!this.#test || this.#test(this.regs)) return true;
    return false;
  }
}

class Project extends Operator {
  readonly #input: Operator;
  readonly #outputs: Array<{ f: Evaluate; reg: number }>;

  constructor(input: Operator, plan: PlanOf<'project'>, regs: Row) {
    super(regs);
    this.#input = input;
    this.#outputs = plan.outputs.map(({ e, reg }) => ({ f: compile(e), reg }));
  }

  protected start(): void {
    this.#input.open();
  }

  protected advance(): boolean {
    if (!this.#input.next()) return false;
    for (const { f, reg } of this.#outputs) this.regs[reg] = f(this.regs);
    return true;
  }
}

class Distinct extends Operator {
  readonly #input: Operator;
  readonly #columns: number[];
  #seen = new Set<string>();

  constructor(input: Operator, columns: number[], regs: Row) {
    super(regs);
    this.#input = input;
    this.#columns = columns;
  }

  protected start(): void {
    this.#seen = new Set();
    this.#input.open();
  }

  protected advance(): boolean {
    while (this.#input.next()) {
      const key = rowKey(this.#columns.map((r) => this.regs[r]));
      if (this.#seen.has(key)) continue;
      this.#seen.add(key);
      return true;
    }
    return false;
  }
}

class Limit extends Operator {
  readonly #input: Operator;
  readonly #limit: number;
  readonly #offset: number;
  #taken = 0;
  #skipped = false;

  constructor(input: Operator, limit: number, offset: number, regs: Row) {
    super(regs);
    this.#input = input;
    this.#limit = limit;
    this.#offset = offset;
  }

  protected start(): void {
    this.#taken = 0;
    this.#skipped = false;
    if (this.#limit > 0) this.#input.open();
  }

  protected advance(): boolean {
    // Checked before pulling, so the input never does work for a row that would be thrown away.
    if (this.#taken >= this.#limit) return false;
    if (!this.#skipped) {
      this.#skipped = true;
      for (let i = 0; i < this.#offset; i++) if (!this.#input.next()) return false;
    }
    if (!this.#input.next()) return false;
    this.#taken++;
    return true;
  }
}

interface SortRow {
  row: Row;
  /** Arrival order, which makes the sort stable. */
  seq: number;
}

/** Full sort, or a bounded heap of the best N rows when the query has a LIMIT. */
class Sort extends Operator {
  readonly #input: Operator;
  readonly #plan: PlanOf<'sort'>;
  readonly #ranges: RegRange[];
  readonly #keys: Array<{ at: number; desc: boolean }>;
  #sorted: SortRow[] = [];
  #at = 0;

  constructor(input: Operator, plan: PlanOf<'sort'>, regs: Row) {
    super(regs);
    this.#input = input;
    this.#plan = plan;
    this.#ranges = plan.regs.map((start) => ({ start, count: 1 }));
    this.#keys = plan.keys.map((k) => ({ at: plan.regs.indexOf(k.reg), desc: k.desc }));
  }

  #compare = (a: SortRow, b: SortRow): number => {
    for (const { at, desc } of this.#keys) {
      const c = compareValues(a.row[at], b.row[at]);
      if (c !== 0) return desc ? -c : c;
    }
    return a.seq - b.seq;
  };

  protected start(): void {
    const { limit } = this.#plan;
    this.#at = 0;
    this.#sorted = [];
    if (limit === 0) return;
    const heap: SortRow[] = [];
    let seq = 0;
    this.#input.open();
    while (this.#input.next()) {
      const item = { row: save(this.regs, this.#ranges), seq: seq++ };
      if (limit === null || heap.length < limit) {
        heap.push(item);
        if (limit !== null && heap.length === limit) for (let i = (limit >> 1) - 1; i >= 0; i--) this.#sink(heap, i);
      } else if (this.#compare(item, heap[0]) < 0) {
        heap[0] = item;
        this.#sink(heap, 0);
      }
    }
    this.#sorted = heap.sort(this.#compare);
  }

  /** Max-heap: the worst row kept so far sits at the top, ready to be replaced. */
  #sink(heap: SortRow[], start: number): void {
    let i = start;
    for (;;) {
      let worst = i;
      for (const child of [2 * i + 1, 2 * i + 2]) if (child < heap.length && this.#compare(heap[child], heap[worst]) > 0) worst = child;
      if (worst === i) return;
      [heap[i], heap[worst]] = [heap[worst], heap[i]];
      i = worst;
    }
  }

  protected advance(): boolean {
    if (this.#at >= this.#sorted.length) return false;
    restore(this.regs, this.#ranges, this.#sorted[this.#at++].row);
    return true;
  }
}

interface Accumulator {
  count: number;
  /** Running sum with a separate correction term (Neumaier), so adding many reals stays accurate. */
  sum: number;
  correction: number;
  extreme: Value;
  seen: Set<Value> | null;
}

class Aggregate extends Operator {
  readonly #input: Operator;
  readonly #groups: Array<{ f: Evaluate; reg: number }>;
  readonly #specs: Array<AggregateSpec & { f: Evaluate | null; exact: boolean }>;
  #results: Array<{ keys: Row; accumulators: Accumulator[] }> = [];
  #at = 0;

  constructor(input: Operator, plan: PlanOf<'aggregate'>, regs: Row) {
    super(regs);
    this.#input = input;
    this.#groups = plan.groups.map(({ e, reg }) => ({ f: compile(e), reg }));
    this.#specs = plan.aggregates.map((a) => ({ ...a, f: a.arg && compile(a.arg), exact: a.arg?.type === 'INTEGER' }));
  }

  protected start(): void {
    const groups = new Map<string, { keys: Row; accumulators: Accumulator[] }>();
    const fresh = (): Accumulator[] =>
      this.#specs.map((s) => ({ count: 0, sum: 0, correction: 0, extreme: null, seen: s.distinct ? new Set() : null }));
    this.#input.open();
    while (this.#input.next()) {
      const keys = this.#groups.map((g) => g.f(this.regs));
      const id = rowKey(keys);
      let group = groups.get(id);
      if (!group) groups.set(id, (group = { keys, accumulators: fresh() }));
      for (let i = 0; i < this.#specs.length; i++) this.#add(this.#specs[i], group.accumulators[i]);
    }
    // Without GROUP BY there is always exactly one result row, even for empty input.
    if (this.#groups.length === 0 && groups.size === 0) groups.set('', { keys: [], accumulators: fresh() });
    this.#results = [...groups.values()];
    this.#at = 0;
  }

  #add(spec: { fn: AggregateSpec['fn']; f: Evaluate | null; exact: boolean }, acc: Accumulator): void {
    if (!spec.f) {
      acc.count++;
      return;
    }
    const v = spec.f(this.regs);
    if (v === null) return;
    if (acc.seen) {
      if (acc.seen.has(v)) return;
      acc.seen.add(v);
    }
    acc.count++;
    if (spec.fn === 'MIN' || spec.fn === 'MAX') {
      const c = acc.extreme === null ? 0 : compareValues(v, acc.extreme);
      if (acc.extreme === null || (spec.fn === 'MIN' ? c < 0 : c > 0)) acc.extreme = v;
    } else if (spec.fn !== 'COUNT') {
      const x = v as number;
      if (spec.exact && spec.fn === 'SUM') {
        acc.sum = integer(acc.sum + x);
        return;
      }
      const sum = acc.sum + x;
      acc.correction += Math.abs(acc.sum) >= Math.abs(x) ? acc.sum - sum + x : x - sum + acc.sum;
      acc.sum = sum;
    }
  }

  protected advance(): boolean {
    if (this.#at >= this.#results.length) return false;
    const { keys, accumulators } = this.#results[this.#at++];
    this.#groups.forEach((g, i) => (this.regs[g.reg] = keys[i]));
    this.#specs.forEach((s, i) => (this.regs[s.reg] = result(s.fn, accumulators[i])));
    return true;
  }
}

function result(fn: AggregateSpec['fn'], acc: Accumulator): Value {
  if (fn === 'COUNT') return acc.count;
  if (acc.count === 0) return null;
  if (fn === 'MIN' || fn === 'MAX') return acc.extreme;
  const sum = Number.isFinite(acc.correction) ? acc.sum + acc.correction : acc.sum;
  return fn === 'AVG' ? sum / acc.count : sum;
}

