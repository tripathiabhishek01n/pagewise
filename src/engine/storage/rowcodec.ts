// Copyright (c) 2026 Abhishek Tripathi. MIT License.
import type { Value } from '../values.ts';

/**
 * Row serialisation. Each column is a tag byte and a payload:
 *   0 NULL | 1 integer >= 0, varint | 2 integer < 0, varint of its magnitude
 *   3 double, 8 bytes | 4 text, varint byte length + UTF-8
 */
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const scratch = new DataView(new ArrayBuffer(8));

function pushVarint(out: number[], n: number): void {
  while (n >= 128) {
    out.push((n % 128) + 128);
    n = Math.floor(n / 128);
  }
  out.push(n);
}

export function encodeRow(values: readonly Value[]): Uint8Array {
  const out: number[] = [];
  for (const v of values) {
    if (v === null) {
      out.push(0);
    } else if (typeof v === 'string') {
      const bytes = encoder.encode(v);
      out.push(4);
      pushVarint(out, bytes.length);
      for (const b of bytes) out.push(b);
    } else if (Number.isSafeInteger(v)) {
      out.push(v >= 0 ? 1 : 2);
      pushVarint(out, Math.abs(v));
    } else {
      scratch.setFloat64(0, v);
      out.push(3);
      for (let i = 0; i < 8; i++) out.push(scratch.getUint8(i));
    }
  }
  return Uint8Array.from(out);
}

/**
 * Decodes `count` columns into `into` starting at `base`. Columns not marked in
 * `needed` are skipped without building their value.
 */
export function decodeRow(d: Uint8Array, count: number, into: Value[], base: number, needed?: readonly boolean[]): void {
  let at = 0;
  const varint = (): number => {
    let n = 0;
    let scale = 1;
    for (;;) {
      const b = d[at++];
      n += (b & 127) * scale;
      if (b < 128) return n;
      scale *= 128;
    }
  };
  for (let i = 0; i < count; i++) {
    const want = needed === undefined || needed[i];
    const tag = d[at++];
    let v: Value = null;
    if (tag === 1) v = varint();
    else if (tag === 2) v = -varint();
    else if (tag === 3) {
      for (let j = 0; j < 8; j++) scratch.setUint8(j, d[at + j]);
      v = scratch.getFloat64(0);
      at += 8;
    } else if (tag === 4) {
      const length = varint();
      if (want) v = text(d, at, length);
      at += length;
    }
    if (want) into[base + i] = v;
  }
}

/** Short ASCII strings are far quicker to build by hand than through TextDecoder. */
function text(d: Uint8Array, at: number, length: number): string {
  if (length < 48) {
    let s = '';
    let i = 0;
    for (; i < length; i++) {
      const b = d[at + i];
      if (b >= 128) break;
      s += String.fromCharCode(b);
    }
    if (i === length) return s;
  }
  return decoder.decode(d.subarray(at, at + length));
}
