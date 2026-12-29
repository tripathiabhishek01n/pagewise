// Copyright (c) 2026 Abhishek Tripathi. MIT License.
import { describe, expect, it } from 'vitest';
import { afterNulls, afterPrefix, decodeKey, encodeKey, trailingRowid } from '../src/engine/storage/keycodec.ts';
import { compareBytes } from '../src/engine/storage/page.ts';
import { decodeRow, encodeRow } from '../src/engine/storage/rowcodec.ts';
import { compareValues } from '../src/engine/values.ts';
import type { Value } from '../src/engine/values.ts';
import { Random } from '../src/sample/random.ts';

const SPECIAL: Value[] = [
  null, 0, -0, 1, -1, 0.1, -0.1, 127, 128, 16384, -300, Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER, 1e300, -1e300, 5e-324, 2 ** 53,
  '', '\0', '\0\0', 'a', 'a\0', 'a\0b', 'ab', 'é', '\uffff', '😀', 'z'.repeat(300),
];

function randomValue(r: Random): Value {
  if (r.chance(0.5)) return r.pick(SPECIAL);
  if (r.chance(0.5)) return r.chance(0.5) ? r.int(-1000, 1000) : (r.next() - 0.5) * 10 ** r.int(-5, 20);
  return Array.from({ length: r.int(0, 6) }, () => r.pick(['a', 'b', '\0', 'é', '😀', '\uffee'])).join('');
}

describe('key encoding', () => {
  it('orders bytes exactly as the values, for multi-column keys', () => {
    const r = new Random(7);
    for (let i = 0; i < 20000; i++) {
      const a = [randomValue(r), randomValue(r)];
      const b = [r.chance(0.4) ? a[0] : randomValue(r), randomValue(r)];
      const expected = Math.sign(compareValues(a[0], b[0]) || compareValues(a[1], b[1]));
      expect(Math.sign(compareBytes(encodeKey(a), encodeKey(b)))).toBe(expected);
    }
  });

  it('decodes to the original values', () => {
    const key = encodeKey([...SPECIAL, 42]);
    expect(decodeKey(key)).toEqual([...SPECIAL.map((v) => (v === 0 ? 0 : v)), 42]);
    expect(trailingRowid(key)).toBe(42);
    expect(trailingRowid(encodeKey(['x', -7]))).toBe(-7);
  });

  it('bounds a prefix from both sides', () => {
    const prefix = encodeKey(['a']);
    for (const v of SPECIAL) {
      const key = encodeKey(['a', v]);
      expect(compareBytes(prefix, key)).toBeLessThan(0);
      expect(compareBytes(key, afterPrefix(prefix))).toBeLessThan(0);
      expect(compareBytes(key, afterNulls(prefix)) < 0).toBe(v === null);
    }
    expect(compareBytes(encodeKey(['a\0']), afterPrefix(prefix))).toBeGreaterThan(0);
  });
});

describe('row encoding', () => {
  it('round-trips every kind of value and skips unneeded columns', () => {
    const bytes = encodeRow(SPECIAL);
    const all: Value[] = [];
    decodeRow(bytes, SPECIAL.length, all, 0);
    expect(all).toEqual(SPECIAL.map((v) => (v === 0 ? 0 : v)));
    const some: Value[] = [];
    decodeRow(bytes, SPECIAL.length, some, 0, SPECIAL.map((_, i) => i === SPECIAL.length - 1));
    expect(some[SPECIAL.length - 1]).toBe('z'.repeat(300));
    expect(Object.keys(some)).toHaveLength(1);
  });
});
