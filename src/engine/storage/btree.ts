// Copyright (c) 2026 Abhishek Tripathi. MIT License.
import {
  CAPACITY,
  INTERNAL,
  LEAF,
  MAX_KEY,
  cellCount,
  cellKey,
  cellValue,
  child,
  childIndex,
  compareBytes,
  entries,
  format,
  freeBytes,
  insertCell,
  internalCell,
  isLeaf,
  leafCell,
  leafPages,
  level,
  lowerBound,
  next,
  pageType,
  prev,
  readCells,
  removeCell,
  setEntries,
  setLeafPages,
  setNext,
  setPrev,
  u16,
  usedBytes,
  writeCells,
} from './page.ts';
import type { IoSink, Pager } from './pager.ts';

interface Split {
  separator: Uint8Array;
  right: number;
}

export interface TreeInfo {
  entries: number;
  leafPages: number;
  height: number;
}

/** Below this many used bytes a page tries to merge with, or borrow from, a sibling. */
const UNDERFLOW = Math.floor(CAPACITY / 3);

/**
 * A B+ tree over byte-string keys. Values live only in the leaves, which are
 * linked in both directions for range scans.
 *
 * The root page never moves, so the catalog can store its id once. When the root
 * splits, its content moves to a new page and it becomes the parent; when it is
 * left with one child, that child's content moves back in.
 */
export class BTree {
  readonly root: number;
  readonly #pager: Pager;
  #leafDelta = 0;

  constructor(pager: Pager, root: number) {
    this.#pager = pager;
    this.root = root;
  }

  static create(pager: Pager): BTree {
    const id = pager.allocate(LEAF, 0);
    setLeafPages(pager.write(id), 1);
    return new BTree(pager, id);
  }

  info(): TreeInfo {
    const d = this.#pager.peek(this.root);
    return { entries: entries(d), leafPages: leafPages(d), height: level(d) + 1 };
  }

  get(key: Uint8Array, sink?: IoSink): Uint8Array | null {
    const d = this.#findLeaf(key, sink).data;
    const i = lowerBound(d, key);
    return i < cellCount(d) && compareBytes(cellKey(d, i), key) === 0 ? cellValue(d, i) : null;
  }

  lastKey(sink?: IoSink): Uint8Array | null {
    let d = this.#pager.get(this.root, sink);
    while (!isLeaf(d)) d = this.#pager.get(child(d, cellCount(d) - 1), sink);
    const n = cellCount(d);
    return n === 0 ? null : cellKey(d, n - 1).slice();
  }

  /** Inserts or replaces. Returns true if the key was new. */
  put(key: Uint8Array, value: Uint8Array, sink?: IoSink): boolean {
    if (key.length > MAX_KEY) throw new Error(`Key of ${key.length} bytes exceeds the ${MAX_KEY} byte limit.`);
    this.#leafDelta = 0;
    const result = { added: true };
    const split = this.#insert(this.root, key, value, result, sink);
    if (split) this.#growRoot(split, sink);
    this.#updateRoot(result.added ? 1 : 0, sink);
    return result.added;
  }

  delete(key: Uint8Array, sink?: IoSink): boolean {
    this.#leafDelta = 0;
    const result = { removed: false };
    this.#remove(this.root, key, result, sink);
    if (!result.removed) return false;
    this.#shrinkRoot(sink);
    this.#updateRoot(-1, sink);
    return true;
  }

  /** Every page of the tree, parents before children. */
  pages(): number[] {
    const out: number[] = [];
    const walk = (id: number): void => {
      out.push(id);
      const d = this.#pager.peek(id);
      if (!isLeaf(d)) for (let i = -1; i < cellCount(d); i++) walk(child(d, i));
    };
    walk(this.root);
    return out;
  }

  destroy(): void {
    for (const id of this.pages()) this.#pager.free(id);
  }

  /**
   * Iterates keys in [low, high), forwards or backwards. The tree must not be
   * modified while a cursor is open; writers collect their row ids first.
   */
  scan(low: Uint8Array | null, high: Uint8Array | null, reverse = false, sink?: IoSink): Cursor {
    return reverse ? this.#scanBackward(low, high, sink) : this.#scanForward(low, high, sink);
  }

  #scanForward(low: Uint8Array | null, high: Uint8Array | null, sink?: IoSink): Cursor {
    let d = low ? this.#findLeaf(low, sink).data : this.#edgeLeaf(-1, sink);
    let i = low ? lowerBound(d, low) : 0;
    const cursor = new Cursor(() => {
      while (i >= cellCount(d)) {
        const id = next(d);
        if (id === 0) return false;
        d = this.#pager.get(id, sink);
        i = 0;
      }
      const key = cellKey(d, i);
      if (high && compareBytes(key, high) >= 0) return false;
      cursor.key = key;
      cursor.value = cellValue(d, i);
      i++;
      return true;
    });
    return cursor;
  }

  #scanBackward(low: Uint8Array | null, high: Uint8Array | null, sink?: IoSink): Cursor {
    let d = high ? this.#findLeaf(high, sink).data : this.#edgeLeaf(1, sink);
    let i = (high ? lowerBound(d, high) : cellCount(d)) - 1;
    const cursor = new Cursor(() => {
      while (i < 0) {
        const id = prev(d);
        if (id === 0) return false;
        d = this.#pager.get(id, sink);
        i = cellCount(d) - 1;
      }
      const key = cellKey(d, i);
      if (low && compareBytes(key, low) < 0) return false;
      cursor.key = key;
      cursor.value = cellValue(d, i);
      i--;
      return true;
    });
    return cursor;
  }

  #findLeaf(key: Uint8Array, sink?: IoSink): { id: number; data: Uint8Array } {
    let id = this.root;
    let data = this.#pager.get(id, sink);
    while (!isLeaf(data)) {
      id = child(data, childIndex(data, key));
      data = this.#pager.get(id, sink);
    }
    return { id, data };
  }

  #edgeLeaf(side: -1 | 1, sink?: IoSink): Uint8Array {
    let d = this.#pager.get(this.root, sink);
    while (!isLeaf(d)) d = this.#pager.get(child(d, side < 0 ? -1 : cellCount(d) - 1), sink);
    return d;
  }

  #insert(id: number, key: Uint8Array, value: Uint8Array, result: { added: boolean }, sink?: IoSink): Split | null {
    const d = this.#pager.get(id, sink);
    if (isLeaf(d)) {
      const page = this.#pager.write(id);
      const at = lowerBound(page, key);
      if (at < cellCount(page) && compareBytes(cellKey(page, at), key) === 0) {
        removeCell(page, at);
        result.added = false;
      }
      const cell = leafCell(key, value);
      return insertCell(page, at, cell) ? null : this.#splitLeaf(id, at, cell, sink);
    }
    const at = childIndex(d, key);
    const split = this.#insert(child(d, at), key, value, result, sink);
    if (!split) return null;
    const page = this.#pager.write(id);
    const cell = internalCell(split.separator, split.right);
    return insertCell(page, at + 1, cell) ? null : this.#splitInternal(id, at + 1, cell, sink);
  }

  #splitLeaf(id: number, at: number, cell: Uint8Array, sink?: IoSink): Split {
    const left = this.#pager.write(id);
    const cells = readCells(left);
    cells.splice(at, 0, cell);
    // Appending past the last key (sequential ids, index builds) leaves the old page full instead of half empty.
    const appending = next(left) === 0 && at === cells.length - 1;
    const cut = appending ? cells.length - 1 : balancedCut(cells, 0);
    const rightId = this.#pager.allocate(LEAF, 0);
    const right = this.#pager.write(rightId, sink);
    writeCells(left, cells.slice(0, cut));
    writeCells(right, cells.slice(cut));
    const after = next(left);
    setNext(right, after);
    setPrev(right, id);
    setNext(left, rightId);
    if (after !== 0) setPrev(this.#pager.write(after, sink), rightId);
    this.#leafDelta++;
    return { separator: shortestSeparator(cellKey(left, cut - 1), cellKey(right, 0)), right: rightId };
  }

  #splitInternal(id: number, at: number, cell: Uint8Array, sink?: IoSink): Split {
    const left = this.#pager.write(id);
    const cells = readCells(left);
    cells.splice(at, 0, cell);
    const middle = at === cells.length - 1 ? cells.length - 2 : balancedCut(cells, 1);
    const rightId = this.#pager.allocate(INTERNAL, level(left));
    const right = this.#pager.write(rightId, sink);
    const separator = internalCellKey(cells[middle]);
    setNext(right, internalCellChild(cells[middle]));
    writeCells(right, cells.slice(middle + 1));
    writeCells(left, cells.slice(0, middle));
    return { separator, right: rightId };
  }

  #growRoot(split: Split, sink?: IoSink): void {
    const root = this.#pager.write(this.root);
    const lvl = level(root);
    const total = entries(root);
    const leaves = leafPages(root);
    const leftId = this.#pager.allocate(pageType(root), lvl);
    const left = this.#pager.write(leftId, sink);
    left.set(root);
    setEntries(left, 0);
    setLeafPages(left, 0);
    if (isLeaf(left)) setPrev(this.#pager.write(split.right), leftId);
    format(root, INTERNAL, lvl + 1);
    setNext(root, leftId);
    setEntries(root, total);
    setLeafPages(root, leaves);
    insertCell(root, 0, internalCell(split.separator, split.right));
  }

  /** Returns true if the page is now too empty. */
  #remove(id: number, key: Uint8Array, result: { removed: boolean }, sink?: IoSink): boolean {
    const d = this.#pager.get(id, sink);
    if (isLeaf(d)) {
      const at = lowerBound(d, key);
      if (at >= cellCount(d) || compareBytes(cellKey(d, at), key) !== 0) return false;
      const page = this.#pager.write(id);
      removeCell(page, at);
      result.removed = true;
      return usedBytes(page) < UNDERFLOW;
    }
    const at = childIndex(d, key);
    if (!this.#remove(child(d, at), key, result, sink)) return false;
    this.#rebalance(id, at, sink);
    return usedBytes(this.#pager.get(id)) < UNDERFLOW;
  }

  /** Fixes the underfull child `at` of `parentId` by merging it with a neighbour or sharing cells evenly. */
  #rebalance(parentId: number, at: number, sink?: IoSink): void {
    const parent = this.#pager.write(parentId);
    if (cellCount(parent) === 0) return;
    const leftAt = Math.max(at - 1, -1);
    const sepAt = leftAt + 1;
    const leftId = child(parent, leftAt);
    const rightId = child(parent, sepAt);
    const left = this.#pager.write(leftId, sink);
    const right = this.#pager.write(rightId, sink);
    const leaf = isLeaf(left);
    const oldSeparator = cellKey(parent, sepAt).slice();

    const cells = readCells(left);
    if (!leaf) cells.push(internalCell(oldSeparator, next(right)));
    cells.push(...readCells(right));

    if (cells.reduce((n, c) => n + c.length + 2, 0) <= CAPACITY) {
      writeCells(left, cells);
      if (leaf) {
        const after = next(right);
        setNext(left, after);
        if (after !== 0) setPrev(this.#pager.write(after, sink), leftId);
        this.#leafDelta--;
      }
      removeCell(parent, sepAt);
      this.#pager.free(rightId);
      return;
    }

    const cut = balancedCut(cells, leaf ? 0 : 1);
    const separator = leaf
      ? shortestSeparator(leafCellKey(cells[cut - 1]), leafCellKey(cells[cut]))
      : internalCellKey(cells[cut]);
    // A longer separator may not fit in the parent. An underfull page is valid, so leave it.
    if (freeBytes(parent) + oldSeparator.length < separator.length) return;
    removeCell(parent, sepAt);
    insertCell(parent, sepAt, internalCell(separator, rightId));
    writeCells(left, cells.slice(0, cut));
    if (!leaf) setNext(right, internalCellChild(cells[cut]));
    writeCells(right, cells.slice(leaf ? cut : cut + 1));
  }

  #shrinkRoot(sink?: IoSink): void {
    let root = this.#pager.get(this.root);
    while (!isLeaf(root) && cellCount(root) === 0) {
      root = this.#pager.write(this.root);
      const total = entries(root);
      const leaves = leafPages(root);
      const onlyChild = next(root);
      root.set(this.#pager.get(onlyChild, sink));
      setEntries(root, total);
      setLeafPages(root, leaves);
      this.#pager.free(onlyChild);
    }
  }

  #updateRoot(delta: number, sink?: IoSink): void {
    if (delta === 0 && this.#leafDelta === 0) return;
    const root = this.#pager.write(this.root, delta === 0 ? undefined : sink);
    setEntries(root, entries(root) + delta);
    setLeafPages(root, leafPages(root) + this.#leafDelta);
  }

  /**
   * Checks every structural invariant and throws on the first violation: key
   * order within and across pages, separators bounding their subtrees, uniform
   * depth, sibling links, byte accounting, and the counters on the root.
   */
  verify(): void {
    const fail = (id: number, why: string): never => {
      throw new Error(`B+ tree ${this.root}, page ${id}: ${why}`);
    };
    const leaves: number[] = [];
    let total = 0;
    const walk = (id: number, expected: number | null, low: Uint8Array | null, high: Uint8Array | null, onlyChild: boolean): void => {
      const d = this.#pager.peek(id);
      if (pageType(d) !== LEAF && pageType(d) !== INTERNAL) fail(id, `unexpected page type ${pageType(d)}`);
      if (expected !== null && level(d) !== expected) fail(id, `level ${level(d)}, expected ${expected}`);
      if (isLeaf(d) !== (level(d) === 0)) fail(id, 'leaf flag and level disagree');
      const n = cellCount(d);
      const bytes = readCells(d).reduce((sum, c) => sum + c.length + 2, 0);
      if (bytes !== usedBytes(d) || u16(d, 4) < 24 + n * 2) fail(id, 'byte accounting is wrong');
      for (let i = 0; i < n; i++) {
        const key = cellKey(d, i);
        if (i > 0 && compareBytes(cellKey(d, i - 1), key) >= 0) fail(id, `keys ${i - 1} and ${i} are out of order`);
        if (low && compareBytes(key, low) < 0) fail(id, `key ${i} is below its separator`);
        if (high && compareBytes(key, high) >= 0) fail(id, `key ${i} is not below the next separator`);
      }
      if (isLeaf(d)) {
        if (n === 0 && id !== this.root && !onlyChild) fail(id, 'empty leaf');
        leaves.push(id);
        total += n;
        return;
      }
      if (id === this.root && n === 0) fail(id, 'internal root with a single child');
      for (let i = -1; i < n; i++) {
        walk(child(d, i), level(d) - 1, i < 0 ? low : cellKey(d, i), i + 1 < n ? cellKey(d, i + 1) : high, n === 0);
      }
    };
    walk(this.root, null, null, null, false);
    leaves.forEach((id, i) => {
      const d = this.#pager.peek(id);
      if (next(d) !== (leaves[i + 1] ?? 0)) fail(id, 'next link is wrong');
      if (prev(d) !== (leaves[i - 1] ?? 0)) fail(id, 'previous link is wrong');
    });
    const info = this.info();
    if (info.entries !== total) fail(this.root, `counts ${info.entries} entries but holds ${total}`);
    if (info.leafPages !== leaves.length) fail(this.root, `counts ${info.leafPages} leaves but has ${leaves.length}`);
  }
}

/** Call `next()` first; `key` and `value` are views into the page, valid until the following call. */
export class Cursor {
  key: Uint8Array = new Uint8Array(0);
  value: Uint8Array = new Uint8Array(0);
  readonly next: () => boolean;

  constructor(advance: () => boolean) {
    this.next = advance;
  }
}

/**
 * Where to divide cells so both halves are as equal in bytes as possible.
 * `consumed` is 1 for internal pages, whose cell at the cut moves up a level.
 */
function balancedCut(cells: readonly Uint8Array[], consumed: 0 | 1): number {
  const total = cells.reduce((n, c) => n + c.length + 2, 0);
  let best = 1;
  let bestGap = Infinity;
  let left = 0;
  for (let i = 1; i < cells.length - consumed; i++) {
    left += cells[i - 1].length + 2;
    const right = total - left - (consumed ? cells[i].length + 2 : 0);
    const gap = Math.abs(left - right);
    if (gap < bestGap) {
      best = i;
      bestGap = gap;
    }
  }
  return best;
}

/** The shortest byte string s with left < s <= right. Short separators mean more children per page. */
export function shortestSeparator(left: Uint8Array, right: Uint8Array): Uint8Array {
  let i = 0;
  while (i < left.length && i < right.length && left[i] === right[i]) i++;
  return right.slice(0, i + 1);
}

const leafCellKey = (cell: Uint8Array): Uint8Array => cell.subarray(4, 4 + u16(cell, 0));
const internalCellKey = (cell: Uint8Array): Uint8Array => cell.slice(6);
const internalCellChild = (cell: Uint8Array): number => cell[2] * 0x1000000 + ((cell[3] << 16) | (cell[4] << 8) | cell[5]);

