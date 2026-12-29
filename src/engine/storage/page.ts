// Copyright (c) 2026 Abhishek Tripathi. MIT License.
/**
 * Slotted page layout, 4096 bytes, big-endian.
 *
 *   0  type        1 leaf, 2 internal, 3 overflow, 4 free
 *   1  level       0 for leaves, parents count up
 *   2  cellCount   u16 (payload length on overflow pages)
 *   4  cellStart   u16, lowest byte used by cell content
 *   6  garbage     u16, bytes lost to deleted cells, recovered by compaction
 *   8  next        u32, right sibling (leaf), leftmost child (internal), next page (overflow, free)
 *  12  prev        u32, left sibling (leaf)
 *  16  entries     u32, total entries in the tree (root page only)
 *  20  leafPages   u32, total leaves in the tree (root page only)
 *  24  slots       u16 each, growing up; cells grow down from the end of the page
 *
 * Leaf cell:      keyLength u16, valueLength u16, key, value
 * Internal cell:  keyLength u16, child u32, key. The child holds keys >= key.
 */
export const PAGE_SIZE = 4096;
export const HEADER_SIZE = 24;
export const CAPACITY = PAGE_SIZE - HEADER_SIZE;

export const LEAF = 1;
export const INTERNAL = 2;
export const OVERFLOW = 3;
export const FREE = 4;

/** Any four cells fit in a page, which guarantees that a split always succeeds. */
export const MAX_KEY = 1000;

export const u16 = (d: Uint8Array, at: number): number => (d[at] << 8) | d[at + 1];
export const u32 = (d: Uint8Array, at: number): number =>
  d[at] * 0x1000000 + ((d[at + 1] << 16) | (d[at + 2] << 8) | d[at + 3]);

export function putU16(d: Uint8Array, at: number, v: number): void {
  d[at] = v >>> 8;
  d[at + 1] = v & 0xff;
}

export function putU32(d: Uint8Array, at: number, v: number): void {
  d[at] = v >>> 24;
  d[at + 1] = (v >>> 16) & 0xff;
  d[at + 2] = (v >>> 8) & 0xff;
  d[at + 3] = v & 0xff;
}

export const pageType = (d: Uint8Array): number => d[0];
export const isLeaf = (d: Uint8Array): boolean => d[0] === LEAF;
export const level = (d: Uint8Array): number => d[1];
export const cellCount = (d: Uint8Array): number => u16(d, 2);
export const next = (d: Uint8Array): number => u32(d, 8);
export const prev = (d: Uint8Array): number => u32(d, 12);
export const setNext = (d: Uint8Array, id: number): void => putU32(d, 8, id);
export const setPrev = (d: Uint8Array, id: number): void => putU32(d, 12, id);
export const entries = (d: Uint8Array): number => u32(d, 16);
export const leafPages = (d: Uint8Array): number => u32(d, 20);
export const setEntries = (d: Uint8Array, n: number): void => putU32(d, 16, n);
export const setLeafPages = (d: Uint8Array, n: number): void => putU32(d, 20, n);

export function format(d: Uint8Array, type: number, lvl: number): void {
  d.fill(0);
  d[0] = type;
  d[1] = lvl;
  putU16(d, 4, PAGE_SIZE);
}

const slotAt = (i: number): number => HEADER_SIZE + i * 2;
export const cellOffset = (d: Uint8Array, i: number): number => u16(d, slotAt(i));

function sizeAt(d: Uint8Array, off: number): number {
  return d[0] === LEAF ? 4 + u16(d, off) + u16(d, off + 2) : 6 + u16(d, off);
}

/** Bytes in use by cells and their slots. */
export function usedBytes(d: Uint8Array): number {
  return PAGE_SIZE - u16(d, 4) - u16(d, 6) + cellCount(d) * 2;
}

export const freeBytes = (d: Uint8Array): number => CAPACITY - usedBytes(d);

export function cellKey(d: Uint8Array, i: number): Uint8Array {
  const off = cellOffset(d, i);
  const start = off + (d[0] === LEAF ? 4 : 6);
  return d.subarray(start, start + u16(d, off));
}

export function cellValue(d: Uint8Array, i: number): Uint8Array {
  const off = cellOffset(d, i);
  const start = off + 4 + u16(d, off);
  return d.subarray(start, start + u16(d, off + 2));
}

/** Child pointer `i` of an internal page; -1 is the leftmost child kept in the header. */
export function child(d: Uint8Array, i: number): number {
  return i < 0 ? next(d) : u32(d, cellOffset(d, i) + 2);
}

export function leafCell(key: Uint8Array, value: Uint8Array): Uint8Array {
  const cell = new Uint8Array(4 + key.length + value.length);
  putU16(cell, 0, key.length);
  putU16(cell, 2, value.length);
  cell.set(key, 4);
  cell.set(value, 4 + key.length);
  return cell;
}

export function internalCell(key: Uint8Array, childId: number): Uint8Array {
  const cell = new Uint8Array(6 + key.length);
  putU16(cell, 0, key.length);
  putU32(cell, 2, childId);
  cell.set(key, 6);
  return cell;
}

export function readCells(d: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let i = 0, n = cellCount(d); i < n; i++) {
    const off = cellOffset(d, i);
    out.push(d.slice(off, off + sizeAt(d, off)));
  }
  return out;
}

/** Replaces all cells. This is also how a page is compacted. */
export function writeCells(d: Uint8Array, cells: readonly Uint8Array[]): void {
  let start = PAGE_SIZE;
  cells.forEach((cell, i) => {
    start -= cell.length;
    d.set(cell, start);
    putU16(d, slotAt(i), start);
  });
  putU16(d, 2, cells.length);
  putU16(d, 4, start);
  putU16(d, 6, 0);
}

/** Inserts a cell in place, compacting first if the free space is fragmented. False if it cannot fit. */
export function insertCell(d: Uint8Array, i: number, cell: Uint8Array): boolean {
  if (freeBytes(d) < cell.length + 2) return false;
  const n = cellCount(d);
  if (u16(d, 4) - slotAt(n) < cell.length + 2) writeCells(d, readCells(d));
  const start = u16(d, 4) - cell.length;
  d.set(cell, start);
  d.copyWithin(slotAt(i + 1), slotAt(i), slotAt(n));
  putU16(d, slotAt(i), start);
  putU16(d, 2, n + 1);
  putU16(d, 4, start);
  return true;
}

export function removeCell(d: Uint8Array, i: number): void {
  const n = cellCount(d);
  const off = cellOffset(d, i);
  const size = sizeAt(d, off);
  if (off === u16(d, 4)) putU16(d, 4, off + size);
  else putU16(d, 6, u16(d, 6) + size);
  d.copyWithin(slotAt(i), slotAt(i + 1), slotAt(n));
  putU16(d, 2, n - 1);
}

export function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return a.length - b.length;
}

function compareCell(d: Uint8Array, i: number, key: Uint8Array): number {
  const off = u16(d, slotAt(i));
  const start = off + (d[0] === LEAF ? 4 : 6);
  const len = u16(d, off);
  const n = Math.min(len, key.length);
  for (let j = 0; j < n; j++) {
    const diff = d[start + j] - key[j];
    if (diff !== 0) return diff;
  }
  return len - key.length;
}

/** Index of the first cell whose key is >= `key`. */
export function lowerBound(d: Uint8Array, key: Uint8Array): number {
  let lo = 0;
  let hi = cellCount(d);
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (compareCell(d, mid, key) < 0) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Which child of an internal page covers `key` (-1 is the leftmost). */
export function childIndex(d: Uint8Array, key: Uint8Array): number {
  let lo = 0;
  let hi = cellCount(d);
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (compareCell(d, mid, key) <= 0) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}
