// Copyright (c) 2026 Abhishek Tripathi. MIT License.
import type { TableInfo } from './catalog.ts';
import type { IoSink } from './storage/pager.ts';
import { compareValues } from './values.ts';
import type { Row, Value } from './values.ts';

/** What ANALYZE remembers about one column. Row counts are not here: the trees always know those exactly. */
export interface ColumnStats {
  distinct: number;
  nullFraction: number;
  /** Values clearly more frequent than average, with their share of all rows. */
  common: Array<[Value, number]>;
  /** Equi-depth histogram: each gap between neighbours holds the same number of non-null rows. */
  bounds: Value[];
}

export interface TableStats {
  rows: number;
  columns: ColumnStats[];
}

const BUCKETS = 100;
const COMMON = 12;

export function analyzeTable(table: TableInfo, sink?: IoSink): TableStats {
  const values: Value[][] = table.columns.map(() => []);
  const row: Row = [];
  let rows = 0;
  const cursor = table.records.scan(null, null, false, sink);
  while (cursor.next()) {
    table.read(cursor.key, cursor.value, row, 0, undefined, sink);
    values.forEach((column, i) => column.push(row[i]));
    rows++;
  }
  return { rows, columns: values.map((column) => analyzeColumn(column)) };
}

function analyzeColumn(all: Value[]): ColumnStats {
  const sorted = all.filter((v) => v !== null).sort(compareValues);
  const counts: Array<[Value, number]> = [];
  for (const v of sorted) {
    const last = counts.at(-1);
    if (last && last[0] === v) last[1]++;
    else counts.push([v, 1]);
  }
  const average = counts.length ? sorted.length / counts.length : 0;
  const few = counts.length <= COMMON;
  const common = counts
    .filter(([, n]) => few || n > average * 1.5)
    .sort((a, b) => b[1] - a[1])
    .slice(0, COMMON)
    .map(([v, n]): [Value, number] => [v, n / all.length]);
  const buckets = Math.min(BUCKETS, Math.max(1, sorted.length - 1));
  const bounds = sorted.length
    ? Array.from({ length: buckets + 1 }, (_, i) => sorted[Math.round((i * (sorted.length - 1)) / buckets)])
    : [];
  return { distinct: counts.length, nullFraction: all.length ? (all.length - sorted.length) / all.length : 0, common, bounds };
}

/** Share of all rows expected to equal `value`. */
export function equalFraction(s: ColumnStats, value: Value): number {
  if (value === null) return 0;
  const known = s.common.find(([v]) => v === value);
  if (known) return known[1];
  const rest = 1 - s.nullFraction - s.common.reduce((sum, [, share]) => sum + share, 0);
  return Math.max(0, rest) / Math.max(1, s.distinct - s.common.length);
}

/** Share of all rows expected to be below `value`. */
export function belowFraction(s: ColumnStats, value: Value): number {
  const { bounds } = s;
  if (value === null || bounds.length < 2) return 0;
  const notNull = 1 - s.nullFraction;
  if (compareValues(value, bounds[0]) <= 0) return 0;
  if (compareValues(value, bounds[bounds.length - 1]) > 0) return notNull;
  let i = 1;
  while (compareValues(value, bounds[i]) > 0) i++;
  return (notNull * (i - 1 + position(value, bounds[i - 1], bounds[i]))) / (bounds.length - 1);
}

/**
 * Where `v` lies between two bucket bounds, 0 to 1. Text is read as a fraction
 * after the shared prefix: base 10 for dates and other digit strings, where most
 * byte values never occur, and base 256 otherwise.
 */
function position(v: Value, low: Value, high: Value): number {
  let a: number;
  let b: number;
  let x: number;
  if (typeof v === 'number') [a, b, x] = [Number(low), Number(high), v];
  else {
    const l = String(low);
    const h = String(high);
    let p = 0;
    while (p < l.length && l[p] === h[p]) p++;
    const numeric = /^[\d-]+$/.test(l + h);
    const strip = (s: string): string => (numeric ? s.slice(p).replaceAll('-', '') : s.slice(p));
    const digit = (code: number): number => (numeric ? Math.min(9, Math.max(0, code - 48)) : Math.min(255, code));
    const digits = (s: string): number => [0, 1, 2, 3].reduce((sum, i) => sum * (numeric ? 10 : 256) + digit(strip(s).charCodeAt(i) || 0), 0);
    [a, b, x] = [digits(l), digits(h), digits(String(v))];
  }
  return b > a ? Math.min(1, Math.max(0, (x - a) / (b - a))) : 0.5;
}
