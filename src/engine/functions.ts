// Copyright (c) 2026 Abhishek Tripathi. MIT License.
import { SqlError } from './errors.ts';
import type { ExprType, SqlType, Value } from './values.ts';
import { compareValues } from './values.ts';

export interface ScalarFunction {
  min: number;
  max: number;
  /** Required type per argument position; positions beyond the list accept anything. */
  params: Array<SqlType | 'number'>;
  /** 'first' is the first argument's type; 'unify' is the common type of all arguments. */
  returns: ExprType | 'first' | 'unify';
  /** Whether any NULL argument makes the result NULL. The body then never sees one. */
  strict: boolean;
  run(args: Value[]): Value;
}

const text = (v: Value): string => v as string;
const num = (v: Value): number => v as number;

/** Scalar functions by upper-case name. Look names up with Object.hasOwn. */
export const FUNCTIONS: Record<string, ScalarFunction> = {
  ABS: { min: 1, max: 1, params: ['number'], returns: 'first', strict: true, run: ([v]) => Math.abs(num(v)) },
  LENGTH: { min: 1, max: 1, params: ['TEXT'], returns: 'INTEGER', strict: true, run: ([v]) => [...text(v)].length },
  LOWER: { min: 1, max: 1, params: ['TEXT'], returns: 'TEXT', strict: true, run: ([v]) => asciiLower(text(v)) },
  UPPER: { min: 1, max: 1, params: ['TEXT'], returns: 'TEXT', strict: true, run: ([v]) => text(v).replace(/[a-z]+/g, (s) => s.toUpperCase()) },
  TRIM: { min: 1, max: 1, params: ['TEXT'], returns: 'TEXT', strict: true, run: ([v]) => text(v).replace(/^ +| +$/g, '') },
  SUBSTR: {
    min: 2,
    max: 3,
    params: ['TEXT', 'INTEGER', 'INTEGER'],
    returns: 'TEXT',
    strict: true,
    run: ([v, start, length]) => substr(text(v), num(start), length === undefined ? undefined : num(length)),
  },
  ROUND: {
    min: 1,
    max: 2,
    params: ['number', 'INTEGER'],
    returns: 'REAL',
    strict: true,
    run: ([v, digits]) => round(num(v), digits === undefined ? 0 : num(digits)),
  },
  COALESCE: { min: 2, max: Infinity, params: [], returns: 'unify', strict: false, run: (args) => args.find((v) => v !== null) ?? null },
  IFNULL: { min: 2, max: 2, params: [], returns: 'unify', strict: false, run: ([a, b]) => a ?? b },
  NULLIF: {
    min: 2,
    max: 2,
    params: [],
    returns: 'first',
    strict: false,
    run: ([a, b]) => (a !== null && b !== null && compareValues(a, b) === 0 ? null : a),
  },
};

export function asciiLower(s: string): string {
  return s.replace(/[A-Z]+/g, (part) => part.toLowerCase());
}

/** SQLite's rules: positions count from 1, negative ones from the end, and a negative length reads backwards. */
function substr(s: string, start: number, length?: number): string {
  const chars = [...s];
  let from = start > 0 ? start - 1 : start < 0 ? chars.length + start : -1;
  let count = length ?? Infinity;
  if (start === 0 && length === undefined) from = 0;
  if (count < 0) {
    from += count;
    count = -count;
  }
  if (from < 0) {
    count += from;
    from = 0;
  }
  return count > 0 ? chars.slice(from, from + count).join('') : '';
}

function round(v: number, digits: number): number {
  const d = Math.min(30, Math.max(0, digits));
  if (Math.abs(v) >= 2 ** 52) return v;
  if (d === 0) return Math.sign(v) * Math.floor(Math.abs(v) + 0.5);
  return Number(v.toFixed(d));
}

export function cast(v: Value, to: SqlType, from: ExprType): Value {
  if (v === null) return null;
  if (to === 'TEXT') return typeof v === 'number' && from === 'REAL' && Number.isInteger(v) && Math.abs(v) < 1e15 ? `${v}.0` : String(v);
  if (typeof v === 'number') return to === 'INTEGER' ? integer(Math.trunc(v)) : v;
  const pattern = to === 'INTEGER' ? /^\s*[+-]?\d+/ : /^\s*[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?/;
  const n = Number(pattern.exec(v)?.[0] ?? 0);
  return to === 'INTEGER' ? integer(n) : n;
}

/** Integers are exact or an error, never silently rounded. */
export function integer(n: number): number {
  if (!Number.isSafeInteger(n)) throw new SqlError('Integer result is outside the supported range of ±2^53');
  return n === 0 ? 0 : n;
}
