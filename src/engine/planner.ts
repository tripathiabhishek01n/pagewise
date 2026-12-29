// Copyright (c) 2026 Abhishek Tripathi. MIT License.
import { conjuncts, tablesOf } from './bind.ts';
import type { Bound, Scope } from './bind.ts';
import type { IndexInfo } from './catalog.ts';
import { SqlError } from './errors.ts';
import { FUNCTIONS } from './functions.ts';
import type { IndexBound, Plan, RegRange } from './plan.ts';
import { inputs } from './plan.ts';
import { Selectivity, isConstant } from './selectivity.ts';

/**
 * Cost constants, in units of one page read. They are relative guesses, not
 * measurements: a page costs far more than handling a row, and a row costs more
 * than testing one condition on it.
 */
export const COST = { page: 1, row: 0.01, condition: 0.0025, hash: 0.015, compare: 0.003 };

const MAX_TABLES = 12;

export interface OrderKey {
  reg: number;
  desc: boolean;
}

interface Condition {
  e: Bound;
  tables: number;
}

/** A plan for some set of tables, and whether its rows already arrive in the wanted order. */
export interface Candidate {
  plan: Plan;
  ordered: boolean;
}

export interface JoinInput {
  join: 'inner' | 'left';
  on: Bound | null;
}

export interface PlanRequest {
  scope: Scope;
  joins: JoinInput[];
  where: Bound | null;
  /** Registers read anywhere in the statement. */
  needed: ReadonlySet<number>;
  /** ORDER BY as plain columns, when an index order could replace the sort. */
  order: OrderKey[] | null;
  rowidReg?: number;
}

/**
 * Finds the cheapest way to produce the joined, filtered rows.
 *
 * Access paths are chosen per table, then join orders are built bottom-up over
 * sets of tables (Selinger-style dynamic programming, left-deep). Conditions
 * from WHERE and inner ON clauses form one pool and are applied as soon as their
 * tables are available. A left-joined table keeps its own ON conditions and may
 * be added only after every table those mention.
 */
export function planJoins(request: PlanRequest): Candidate[] {
  return new JoinPlanner(request).run();
}

class JoinPlanner {
  readonly #scope: Scope;
  readonly #selectivity: Selectivity;
  readonly #needed: ReadonlySet<number>;
  readonly #order: OrderKey[] | null;
  readonly #rowidReg: number | null;
  readonly #pool: Condition[] = [];
  /** ON conditions of tables that are still left joins after simplification. */
  readonly #outer = new Map<number, Condition[]>();

  constructor(request: PlanRequest) {
    this.#scope = request.scope;
    this.#selectivity = new Selectivity(request.scope);
    this.#needed = request.needed;
    this.#order = request.order;
    this.#rowidReg = request.rowidReg ?? null;
    if (request.joins.length > MAX_TABLES) throw new SqlError(`A query can join at most ${MAX_TABLES} tables`);

    const split = (e: Bound | null): Condition[] => conjuncts(e).map((c) => ({ e: c, tables: tablesOf(c) }));
    this.#pool.push(...split(request.where));
    request.joins.forEach((j, t) => {
      if (j.join === 'inner') this.#pool.push(...split(j.on));
      else this.#outer.set(t, split(j.on));
    });
    // A condition that cannot hold for a NULL-extended row makes a left join behave as an inner one.
    for (let changed = true; changed; ) {
      changed = false;
      for (const [t, on] of this.#outer) {
        if (!this.#pool.some((c) => rejectsNulls(c.e, t))) continue;
        this.#pool.push(...on);
        this.#outer.delete(t);
        changed = true;
      }
    }
  }

  run(): Candidate[] {
    const count = this.#scope.tables.length;
    const full = (1 << count) - 1;
    const best = new Map<number, Candidate[]>();
    for (let t = 0; t < count; t++) {
      if (this.#outer.has(t)) continue;
      const conditions = this.#pool.filter((c) => (c.tables & ~(1 << t)) === 0);
      best.set(1 << t, keepUseful(this.#accessPaths(t, conditions)));
    }
    for (let set = 1; set <= full; set++) {
      let lefts = best.get(set);
      if (!lefts) continue;
      // Every way to build this set came from a smaller number, so its candidates are complete by now.
      if (set & (set - 1)) best.set(set, (lefts = keepUseful(lefts)));
      for (let t = 0; t < count; t++) {
        const bit = 1 << t;
        if (set & bit || !this.#mayJoin(set, t)) continue;
        const joined = lefts.flatMap((left) => this.#join(set, left, t));
        best.set(set | bit, [...(best.get(set | bit) ?? []), ...joined]);
      }
    }
    return best.get(full) ?? [];
  }

  #mayJoin(set: number, t: number): boolean {
    const on = this.#outer.get(t);
    return !on || on.every((c) => (c.tables & ~set & ~(1 << t)) === 0);
  }

  /** Estimated rows for a set of tables, the same whatever order they are joined in. */
  #rows(set: number): number {
    let rows = 1;
    for (let t = 0; t < this.#scope.tables.length; t++) {
      if (set & (1 << t) && !this.#outer.has(t)) rows *= this.#selectivity.rows(t);
    }
    for (const [t, on] of this.#outer) if (set & (1 << t)) rows *= this.#matchesOrOne(t, on);
    return rows * this.#selectivity.all(this.#pool.filter((c) => (c.tables & ~set) === 0).map((c) => c.e));
  }

  /** A left join keeps every row of its left side, matched or not. */
  #matchesOrOne(t: number, on: Condition[]): number {
    return Math.max(1, this.#selectivity.rows(t) * this.#selectivity.all(on.map((c) => c.e)));
  }

  #join(set: number, left: Candidate, t: number): Candidate[] {
    const bit = 1 << t;
    const outer = this.#outer.get(t);
    const join = outer ? 'left' : 'inner';
    const all = set | bit;
    const arriving = this.#pool.filter((c) => (c.tables & ~all) === 0 && (c.tables & ~set) !== 0);
    const on = outer ?? arriving;
    const after = outer ? arriving.map((c) => c.e) : [];
    const rows = outer ? this.#rows(set) * this.#matchesOrOne(t, outer) : this.#rows(all);
    const L = left.plan;
    const rightRegs = [this.#range(t)];
    const out: Candidate[] = [];
    const add = (plan: Plan, ordered: boolean): void => {
      if (after.length === 0) {
        out.push({ plan, ordered });
        return;
      }
      const est = {
        rows: this.#rows(all),
        pages: 0,
        startup: plan.est.startup,
        total: plan.est.total + plan.est.rows * COST.condition * after.length,
      };
      out.push({ plan: { k: 'filter', input: plan, conditions: after, est }, ordered });
    };

    // 1. For each left row, look up matches through an index whose bounds come from that row.
    for (const { plan: right } of this.#accessPaths(t, on)) {
      if (right.k !== 'indexScan') continue;
      const bounds = [...right.equal, ...(right.low ? [right.low.e] : []), ...(right.high ? [right.high.e] : [])];
      if (!bounds.some((e) => tablesOf(e) & set)) continue;
      const est = {
        rows,
        pages: 0,
        startup: L.est.startup + right.est.startup,
        total: L.est.total + L.est.rows * right.est.total + rows * COST.row,
      };
      add({ k: 'nestedLoop', left: L, right, join, on: [], rightRegs, indexed: true, est }, left.ordered);
    }

    // The other methods read the new table once, using only conditions on that table alone.
    const local = on.filter((c) => (c.tables & ~bit) === 0);
    const across = on.filter((c) => (c.tables & ~bit) !== 0);
    const right = cheapest(this.#accessPaths(t, local));

    // 2. Hash join on equality conditions between the two sides.
    const keys: Array<{ left: Bound; right: Bound }> = [];
    const residual: Bound[] = [];
    for (const c of across) {
      const sides = c.e.k === 'compare' && c.e.op === '=' ? ([c.e.l, c.e.r] as const) : null;
      const [a, b] = sides ? [tablesOf(sides[0]), tablesOf(sides[1])] : [0, 0];
      if (sides && a === bit && b !== 0 && (b & bit) === 0) keys.push({ left: sides[1], right: sides[0] });
      else if (sides && b === bit && a !== 0 && (a & bit) === 0) keys.push({ left: sides[0], right: sides[1] });
      else residual.push(c.e);
    }
    if (keys.length > 0) {
      const hash = (build: Plan, probe: Plan) => {
        const startup = build.est.total + build.est.rows * COST.hash;
        const work = probe.est.rows * COST.hash + rows * COST.row + residual.length * rows * COST.condition;
        return { rows, pages: 0, startup: startup + probe.est.startup, total: startup + probe.est.total + work };
      };
      const leftKeys = keys.map((k) => k.left);
      const rightKeys = keys.map((k) => k.right);
      add(
        { k: 'hashJoin', build: right, probe: L, join, buildKeys: rightKeys, probeKeys: leftKeys, residual, buildRegs: rightRegs, est: hash(right, L) },
        left.ordered,
      );
      if (!outer) {
        const buildRegs = this.#scope.tables.flatMap((_, i) => (set & (1 << i) ? [this.#range(i)] : []));
        add(
          { k: 'hashJoin', build: L, probe: right, join, buildKeys: leftKeys, probeKeys: rightKeys, residual, buildRegs, est: hash(L, right) },
          false,
        );
      }
    }

    // 3. Compare every pair, reading the new table once and keeping it in memory.
    const stored: Plan = {
      k: 'materialize',
      input: right,
      regs: rightRegs,
      est: { rows: right.est.rows, pages: 0, startup: right.est.startup, total: right.est.total + right.est.rows * COST.row },
    };
    const pairs = L.est.rows * right.est.rows;
    const est = {
      rows,
      pages: 0,
      startup: L.est.startup + stored.est.startup,
      total: L.est.total + stored.est.total + pairs * (COST.row / 2 + across.length * COST.condition) + rows * COST.row,
    };
    add({ k: 'nestedLoop', left: L, right: stored, join, on: across.map((c) => c.e), rightRegs, indexed: false, est }, left.ordered);
    return out;
  }

  #range(t: number): RegRange {
    const { base, table } = this.#scope.tables[t];
    return { start: base, count: table.columns.length };
  }

  /** Every way to read one table, given conditions that use it and tables already joined. */
  #accessPaths(t: number, conditions: Condition[]): Candidate[] {
    const { table, alias, base } = this.#scope.tables[t];
    const tree = table.records.tree.info();
    const needed = table.columns.map((_, c) => this.#needed.has(base + c));
    const common = { table, alias, base, needed, rowidReg: this.#rowidReg };
    const exprs = conditions.map((c) => c.e);
    const rows = tree.entries * this.#selectivity.all(exprs);
    const scanPages = tree.height - 1 + tree.leafPages;
    const out: Candidate[] = [
      {
        plan: {
          k: 'tableScan',
          ...common,
          filter: exprs,
          est: {
            rows,
            pages: scanPages,
            startup: tree.height,
            total: scanPages * COST.page + tree.entries * (COST.row + exprs.length * COST.condition),
          },
        },
        ordered: this.#order !== null && table.rowidColumn >= 0 && this.#satisfies([table.rowidColumn], base, false, conditions),
      },
    ];
    if (table.rowidColumn >= 0) out.push(...this.#indexPaths(t, null, conditions, common, rows));
    for (const index of table.indexes) out.push(...this.#indexPaths(t, index, conditions, common, rows));
    noteAlternatives(out);
    return out;
  }

  #indexPaths(
    t: number,
    index: IndexInfo | null,
    conditions: Condition[],
    common: Pick<Extract<Plan, { k: 'tableScan' }>, 'table' | 'alias' | 'base' | 'needed' | 'rowidReg'>,
    rows: number,
  ): Candidate[] {
    const { table, base } = common;
    const columns = index ? index.columns : [table.rowidColumn];
    const used = new Set<Condition>();
    const equal: Bound[] = [];
    let low: IndexBound | null = null;
    let high: IndexBound | null = null;

    for (const column of columns) {
      const sides = conditions.flatMap((c) => {
        const s = sargable(c.e, t, column);
        return s && !used.has(c) ? [{ c, ...s }] : [];
      });
      const eq = sides.find((s) => s.op === '=');
      if (eq) {
        equal.push(eq.other);
        used.add(eq.c);
        continue;
      }
      for (const s of sides) {
        const bound = { e: s.other, inclusive: s.op.endsWith('=') };
        if (s.op.startsWith('>') && !low) low = bound;
        else if (s.op.startsWith('<') && !high) high = bound;
        else continue;
        used.add(s.c);
      }
      break;
    }

    const covering = index !== null && common.needed.every((n, c) => !n || c === table.rowidColumn || index.columns.includes(c));
    const order = [...columns, ...(index && table.rowidColumn >= 0 ? [table.rowidColumn] : [])];
    const directions = [false, true].filter((reverse) => this.#satisfies(order, base, reverse, conditions));
    const bounded = used.size > 0;
    if (!bounded && !covering && directions.length === 0) return [];

    const tree = (index ? index.tree : table.records.tree).info();
    const unique = equal.length === columns.length && (index === null || index.unique);
    const share = this.#selectivity.all([...used].map((c) => c.e));
    const visited = unique ? Math.min(1, tree.entries) : tree.entries * share;
    const filter = conditions.filter((c) => !used.has(c)).map((c) => c.e);
    const lookups = index !== null && !covering ? visited * table.records.tree.info().height : 0;
    const pages = tree.height + (unique ? 0 : (tree.leafPages - 1) * share) + lookups;
    const plan = (reverse: boolean): Plan => ({
      k: 'indexScan',
      ...common,
      index,
      equal,
      low,
      high,
      reverse,
      covering,
      filter,
      est: {
        rows: unique ? Math.min(rows, 1) : rows,
        pages,
        startup: tree.height,
        total: pages * COST.page + visited * (COST.row + filter.length * COST.condition),
      },
    });
    return directions.length ? directions.map((reverse) => ({ plan: plan(reverse), ordered: true })) : [{ plan: plan(false), ordered: false }];
  }

  /** Whether reading `columns` in order (or reversed) yields the wanted order. Columns fixed by "= constant" are ignored. */
  #satisfies(columns: number[], base: number, reverse: boolean, conditions: Condition[]): boolean {
    if (!this.#order) return false;
    const fixed = new Set<number>();
    for (const { e } of conditions) {
      if (e.k !== 'compare' || e.op !== '=') continue;
      if (e.l.k === 'reg' && isConstant(e.r)) fixed.add(e.l.reg);
      if (e.r.k === 'reg' && isConstant(e.l)) fixed.add(e.r.reg);
    }
    const available = columns.map((c) => base + c).filter((reg) => !fixed.has(reg));
    const wanted = this.#order.filter((k) => !fixed.has(k.reg));
    return wanted.every((k, i) => available[i] === k.reg && k.desc === reverse);
  }
}

/** If the condition compares this column with something not involving its table, returns it as `column op other`. */
function sargable(e: Bound, t: number, column: number): { op: string; other: Bound } | null {
  if (e.k !== 'compare' || e.op === '<>') return null;
  const matches = (side: Bound, other: Bound): boolean =>
    side.k === 'reg' && side.table === t && side.column === column && (tablesOf(other) & (1 << t)) === 0;
  if (matches(e.l, e.r)) return { op: e.op, other: e.r };
  const mirrored = { '=': '=', '<': '>', '<=': '>=', '>': '<', '>=': '<=' };
  return matches(e.r, e.l) ? { op: mirrored[e.op], other: e.l } : null;
}

/** True if the condition can never be true when every column of table `t` is NULL. */
function rejectsNulls(e: Bound, t: number): boolean {
  if (e.k === 'and') return rejectsNulls(e.l, t) || rejectsNulls(e.r, t);
  if (e.k === 'or') return rejectsNulls(e.l, t) && rejectsNulls(e.r, t);
  if (e.k === 'isnull') return e.not && becomesNull(e.e, t);
  return becomesNull(e, t);
}

function becomesNull(e: Bound, t: number): boolean {
  switch (e.k) {
    case 'reg':
      return e.table === t;
    case 'neg':
    case 'not':
    case 'cast':
    case 'in':
      return becomesNull(e.e, t);
    case 'compare':
    case 'math':
    case 'concat':
      return becomesNull(e.l, t) || becomesNull(e.r, t);
    case 'like':
      return becomesNull(e.e, t) || becomesNull(e.pattern, t);
    case 'call':
      return FUNCTIONS[e.name].strict && e.args.some((a) => becomesNull(a, t));
    default:
      return false;
  }
}

function cheapest(candidates: Candidate[]): Plan {
  return candidates.reduce((a, b) => (b.plan.est.total < a.plan.est.total ? b : a)).plan;
}

/** Drops candidates that another one beats on first-row cost, total cost and order alike. */
function keepUseful(candidates: Candidate[]): Candidate[] {
  noteAlternatives(candidates);
  const sorted = [...candidates].sort((a, b) => a.plan.est.total - b.plan.est.total);
  const kept: Candidate[] = [];
  for (const c of sorted) {
    if (!kept.some((k) => k.plan.est.startup <= c.plan.est.startup && (k.ordered || !c.ordered))) kept.push(c);
  }
  return kept;
}

function noteAlternatives(candidates: Candidate[]): void {
  const target = (p: Plan): Plan => (p.k === 'filter' ? p.input : p);
  const byLabel = new Map<string, number>();
  for (const { plan } of candidates) {
    const label = describeChoice(plan);
    byLabel.set(label, Math.min(byLabel.get(label) ?? Infinity, plan.est.total));
  }
  const ranked = [...byLabel].sort((a, b) => a[1] - b[1]);
  for (const { plan } of candidates) {
    const own = describeChoice(plan);
    const others = ranked.filter(([label]) => label !== own).slice(0, 4);
    target(plan).alternatives = [...others.map(([label, cost]) => ({ label, cost, chosen: false })), { label: own, cost: plan.est.total, chosen: true }].sort(
      (a, b) => a.cost - b.cost,
    );
  }
}

export function describeChoice(plan: Plan): string {
  switch (plan.k) {
    case 'tableScan':
      return `Scan all of ${plan.table.name}`;
    case 'indexScan': {
      const how = plan.index ? plan.index.name : 'primary key';
      return `${plan.reverse ? 'Read backwards through' : 'Use'} ${how}${plan.covering ? ' only' : ''}`;
    }
    case 'filter':
      return describeChoice(plan.input);
    case 'nestedLoop':
      return `${plan.indexed ? 'Index nested loop' : 'Nested loop'}: ${tableOrder(plan)}`;
    case 'hashJoin':
      return `Hash join: ${tableOrder(plan)}`;
    default:
      return plan.k;
  }
}

function tableOrder(plan: Plan): string {
  const names: string[] = [];
  const walk = (p: Plan): void => {
    if (p.k === 'tableScan' || p.k === 'indexScan') names.push(p.alias);
    else inputs(p).forEach(walk);
  };
  walk(plan);
  return names.join(', ');
}
