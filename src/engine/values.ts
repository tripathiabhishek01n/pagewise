// Copyright (c) 2026 Abhishek Tripathi. MIT License.
/**
 * Runtime values. SQL integers and reals are both JavaScript numbers; which of
 * the two an expression produces is known statically (see bind.ts), so values
 * carry no type tag of their own.
 */
export type Value = null | number | string;
export type Row = Value[];

export type SqlType = 'INTEGER' | 'REAL' | 'TEXT';
/** The type of an expression. A bare NULL literal is compatible with every type. */
export type ExprType = SqlType | 'NULL';

/**
 * Orders text by Unicode code point, which is also the byte order of its UTF-8
 * form. JavaScript's own `<` compares UTF-16 units and disagrees for characters
 * outside the basic plane, which would make sorts and index scans differ.
 */
export function compareText(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a.charCodeAt(i);
    const y = b.charCodeAt(i);
    if (x !== y) {
      if (x >= 0xd800 && y >= 0xd800) {
        const xs = x <= 0xdfff;
        const ys = y <= 0xdfff;
        if (xs !== ys) return xs ? 1 : -1;
      }
      return x - y;
    }
  }
  return a.length - b.length;
}

/** Total order used by ORDER BY and indexes: NULL first, then numbers, then text. */
export function compareValues(a: Value, b: Value): number {
  if (a === null) return b === null ? 0 : -1;
  if (b === null) return 1;
  if (typeof a === 'number') return typeof b === 'number' ? (a < b ? -1 : a > b ? 1 : 0) : -1;
  return typeof b === 'number' ? 1 : compareText(a, b);
}

/** A string that is equal exactly when two rows are equal (NULL equals NULL here). */
export function rowKey(values: readonly Value[]): string {
  let key = '';
  for (const v of values) {
    if (v === null) key += 'n;';
    else if (typeof v === 'number') key += `${v === 0 ? 0 : v};`;
    else key += `t${v.length}:${v};`;
  }
  return key;
}

/** Text form of a value, given its static type. A REAL always shows a decimal point. */
export function formatValue(v: Value, type: ExprType): string {
  if (v === null) return 'NULL';
  if (type === 'REAL' && typeof v === 'number' && Number.isInteger(v) && Math.abs(v) < 1e15) return `${v}.0`;
  return String(v);
}
