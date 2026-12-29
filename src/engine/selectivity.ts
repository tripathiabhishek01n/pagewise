// Copyright (c) 2026 Abhishek Tripathi. MIT License.
import { conjuncts, contains } from './bind.ts';
import type { Bound, Scope } from './bind.ts';
import { compile } from './compile.ts';
import { belowFraction, equalFraction } from './stats.ts';
import type { ColumnStats } from './stats.ts';
import type { Value } from './values.ts';

/** Guesses used where ANALYZE has not run or cannot help. */
const DEFAULT_RANGE = 1 / 3;
const DEFAULT_LIKE = 0.1;
const DEFAULT_OTHER = 1 / 3;
const DEFAULT_DISTINCT = 200;
/** Floor for a range between two bounds, where the histogram is too coarse to tell. */
const MIN_RANGE = 0.0005;

type Column = Extract<Bound, { k: 'reg' }>;

const isColumn = (e: Bound): e is Column => e.k === 'reg' && e.table >= 0;

export const isConstant = (e: Bound): boolean => !contains(e, (x) => x.k === 'reg' || x.k === 'agg');

export function constantValue(e: Bound): { value: Value } | null {
  if (!isConstant(e)) return null;
  try {
    return { value: compile(e)([]) };
  } catch {
    return null; // An overflow here must surface when the row is evaluated, not while planning.
  }
}

/** Estimates the share of rows for which a condition is true. */
export class Selectivity {
  readonly #scope: Scope;

  constructor(scope: Scope) {
    this.#scope = scope;
  }

  rows(t: number): number {
    return this.#scope.tables[t].table.records.tree.info().entries;
  }

  distinct(c: Column): number {
    const { table } = this.#scope.tables[c.table];
    const rows = Math.max(1, this.rows(c.table));
    const unique =
      c.column === table.rowidColumn || table.indexes.some((i) => i.unique && i.columns.length === 1 && i.columns[0] === c.column);
    if (unique) return rows;
    const stats = this.#stats(c);
    return Math.max(1, Math.min(rows, stats ? stats.distinct : DEFAULT_DISTINCT));
  }

  /**
   * Conditions on different columns are treated as independent. A lower and an
   * upper bound on the same column are not: `x > 10 AND x < 20` keeps the overlap
   * of the two shares, not their product.
   */
  all(conditions: readonly Bound[]): number {
    let share = 1;
    const ranges = new Map<number, { low?: number; high?: number; nulls: number }>();
    for (const e of conditions) {
      const range = this.#range(e);
      if (!range) {
        share *= this.of(e);
        continue;
      }
      const seen = ranges.get(range.reg) ?? { nulls: range.nulls };
      seen[range.side] = Math.min(seen[range.side] ?? 1, this.of(e));
      ranges.set(range.reg, seen);
    }
    for (const { low, high, nulls } of ranges.values()) {
      share *= low !== undefined && high !== undefined ? Math.max(MIN_RANGE, low + high - (1 - nulls)) : (low ?? high ?? 1);
    }
    return share;
  }

  #range(e: Bound): { reg: number; side: 'low' | 'high'; nulls: number } | null {
    if (e.k !== 'compare' || e.op === '=' || e.op === '<>') return null;
    const flipped = !isColumn(e.l);
    const column = flipped ? e.r : e.l;
    if (!isColumn(column) || !isConstant(flipped ? e.l : e.r)) return null;
    const stats = this.#stats(column);
    if (!stats) return null;
    return { reg: column.reg, side: e.op.startsWith('>') !== flipped ? 'low' : 'high', nulls: stats.nullFraction };
  }

  of(e: Bound): number {
    return Math.min(1, Math.max(0, this.#of(e)));
  }

  #of(e: Bound): number {
    const constant = constantValue(e);
    if (constant) return constant.value ? 1 : 0;
    switch (e.k) {
      case 'and':
        return this.all(conjuncts(e));
      case 'or': {
        const l = this.of(e.l);
        const r = this.of(e.r);
        return l + r - l * r;
      }
      case 'not':
        return 1 - this.of(e.e);
      case 'isnull': {
        const share = isColumn(e.e) ? (this.#stats(e.e)?.nullFraction ?? 0.05) : 0.05;
        return e.not ? 1 - share : share;
      }
      case 'in': {
        if (!isColumn(e.e)) return DEFAULT_OTHER;
        const column = e.e;
        const hit = Math.min(1, e.list.reduce((s, x) => s + this.#equal(column, x), 0));
        return e.not ? 1 - hit : hit;
      }
      case 'like':
        return this.#like(e);
      case 'compare':
        return this.#compare(e);
      default:
        return DEFAULT_OTHER;
    }
  }

  #stats(c: Column): ColumnStats | null {
    return this.#scope.tables[c.table].table.stats?.columns[c.column] ?? null;
  }

  #equal(column: Column, other: Bound): number {
    const stats = this.#stats(column);
    const constant = constantValue(other);
    if (constant && stats) return equalFraction(stats, constant.value);
    const own = this.distinct(column);
    const theirs = isColumn(other) ? this.distinct(other) : 1;
    return (1 - (stats?.nullFraction ?? 0)) / Math.max(own, theirs);
  }

  #compare(e: Extract<Bound, { k: 'compare' }>): number {
    const flipped = !isColumn(e.l) && isColumn(e.r);
    const column = flipped ? e.r : e.l;
    const other = flipped ? e.l : e.r;
    if (!isColumn(column)) return e.op === '=' ? 1 / DEFAULT_DISTINCT : DEFAULT_OTHER;
    if (e.op === '=') return this.#equal(column, other);
    if (e.op === '<>') return 1 - this.#equal(column, other);
    const stats = this.#stats(column);
    const constant = constantValue(other);
    if (!stats || !constant) return DEFAULT_RANGE;
    if (constant.value === null) return 0;
    const below = belowFraction(stats, constant.value);
    const equal = equalFraction(stats, constant.value);
    const less = flipped ? e.op === '>' || e.op === '>=' : e.op === '<' || e.op === '<=';
    const inclusive = e.op === '<=' || e.op === '>=';
    if (less) return below + (inclusive ? equal : 0);
    return 1 - stats.nullFraction - below - (inclusive ? 0 : equal);
  }

  /** Tries the pattern on the values ANALYZE kept, which are a fair sample of the column. */
  #like(e: Extract<Bound, { k: 'like' }>): number {
    const stats = isColumn(e.e) ? this.#stats(e.e) : null;
    if (!stats || stats.bounds.length < 2 || !isConstant(e.pattern)) return e.not ? 1 - DEFAULT_LIKE : DEFAULT_LIKE;
    const type = 'TEXT' as const;
    const matches = (value: Value): boolean =>
      compile({ ...e, not: false, e: { k: 'literal', value, type, span: e.span } })([]) === 1;
    const common = stats.common.reduce((s, [v, share]) => s + (matches(v) ? share : 0), 0);
    const covered = stats.common.reduce((s, [, share]) => s + share, 0);
    const sampled = stats.bounds.filter(matches).length / stats.bounds.length;
    const rest = Math.max(0, 1 - stats.nullFraction - covered);
    const hit = Math.max(0.005, common + rest * sampled);
    return e.not ? 1 - stats.nullFraction - hit : hit;
  }
}
