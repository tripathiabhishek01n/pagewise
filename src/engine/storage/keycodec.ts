// Copyright (c) 2026 Abhishek Tripathi. MIT License.
import type { Value } from '../values.ts';

/**
 * Order-preserving key encoding: comparing two encoded keys byte by byte gives
 * the same answer as comparing the values column by column. The B+ tree can
 * therefore stay ignorant of types, and the encoding of a column prefix is a
 * byte prefix of the full key, which is what makes prefix range scans work.
 *
 *   NULL    01
 *   number  02 + IEEE 754 double, big-endian, sign bit flipped (all bits if negative)
 *   text    03 + UTF-8 with 00 escaped as 00 FF, terminated by 00 00
 */
const TAG_NULL = 1;
const TAG_NUMBER = 2;
const TAG_TEXT = 3;

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const scratch = new DataView(new ArrayBuffer(8));

export function encodeKey(values: readonly Value[]): Uint8Array {
  const out: number[] = [];
  for (const v of values) {
    if (v === null) {
      out.push(TAG_NULL);
    } else if (typeof v === 'number') {
      out.push(TAG_NUMBER);
      scratch.setFloat64(0, v === 0 ? 0 : v); // -0 and 0 are the same key
      const negative = scratch.getUint8(0) >= 0x80;
      for (let i = 0; i < 8; i++) {
        const b = scratch.getUint8(i);
        out.push(negative ? 255 - b : i === 0 ? b ^ 0x80 : b);
      }
    } else {
      out.push(TAG_TEXT);
      for (const b of encoder.encode(v)) {
        out.push(b);
        if (b === 0) out.push(0xff);
      }
      out.push(0, 0);
    }
  }
  return Uint8Array.from(out);
}

export function decodeKey(key: Uint8Array): Value[] {
  const out: Value[] = [];
  let at = 0;
  while (at < key.length) {
    const tag = key[at++];
    if (tag === TAG_NULL) {
      out.push(null);
    } else if (tag === TAG_NUMBER) {
      const negative = key[at] < 0x80;
      for (let i = 0; i < 8; i++) {
        const b = key[at + i];
        scratch.setUint8(i, negative ? 255 - b : i === 0 ? b ^ 0x80 : b);
      }
      out.push(scratch.getFloat64(0));
      at += 8;
    } else if (tag === TAG_TEXT) {
      const bytes: number[] = [];
      while (at < key.length && !(key[at] === 0 && key[at + 1] !== 0xff)) {
        bytes.push(key[at]);
        at += key[at] === 0 ? 2 : 1;
      }
      at += 2;
      out.push(decoder.decode(Uint8Array.from(bytes)));
    } else {
      // A shortened separator from an internal page can end in the middle of a value.
      break;
    }
  }
  return out;
}

/** The smallest byte string greater than every key that starts with `prefix`. */
export function afterPrefix(prefix: Uint8Array): Uint8Array {
  const out = new Uint8Array(prefix.length + 1);
  out.set(prefix);
  out[prefix.length] = 0xff;
  return out;
}

/** The smallest key under `prefix` whose next column is not NULL. */
export function afterNulls(prefix: Uint8Array): Uint8Array {
  const out = new Uint8Array(prefix.length + 1);
  out.set(prefix);
  out[prefix.length] = TAG_NUMBER;
  return out;
}

const ROWID_BYTES = 9;

/** Reads the integer row id that ends every table key and secondary index key. */
export function trailingRowid(key: Uint8Array): number {
  const at = key.length - ROWID_BYTES + 1;
  const negative = key[at] < 0x80;
  for (let i = 0; i < 8; i++) {
    const b = key[at + i];
    scratch.setUint8(i, negative ? 255 - b : i === 0 ? b ^ 0x80 : b);
  }
  return scratch.getFloat64(0);
}
