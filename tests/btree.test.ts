// Copyright (c) 2026 Abhishek Tripathi. MIT License.
import { describe, expect, it } from 'vitest';
import { BTree, shortestSeparator } from '../src/engine/storage/btree.ts';
import { MemoryFile } from '../src/engine/storage/file.ts';
import { compareBytes } from '../src/engine/storage/page.ts';
import { Pager } from '../src/engine/storage/pager.ts';
import { PageStore } from '../src/engine/storage/wal.ts';
import { Random } from '../src/sample/random.ts';

function newTree(pool = 64): { tree: BTree; pager: Pager } {
  const pager = new Pager(new PageStore(new MemoryFile(), new MemoryFile()), pool, 200);
  pager.initialise();
  return { tree: BTree.create(pager), pager };
}

const hex = (b: Uint8Array): string => Buffer.from(b).toString('hex');

function randomBytes(r: Random, max: number): Uint8Array {
  // Few distinct byte values and a skewed length, so keys share prefixes and pages hold very uneven cells.
  const length = r.chance(0.1) ? r.int(1, max) : r.int(1, 12);
  return Uint8Array.from({ length }, () => (r.chance(0.7) ? r.int(0, 3) : r.int(0, 255)));
}

/** The tree must agree with a plain sorted array after any sequence of operations. */
function churn(seed: number, steps: number, maxKey: number, maxValue: number): void {
  const r = new Random(seed);
  const { tree, pager } = newTree(16);
  const model = new Map<string, { key: Uint8Array; value: Uint8Array }>();
  for (let step = 0; step < steps; step++) {
    // Alternate between growing and shrinking so both splits and merges reach the root.
    const growing = Math.floor(step / (steps / 6)) % 2 === 0;
    if (r.chance(growing ? 0.8 : 0.15) || model.size === 0) {
      const key = randomBytes(r, maxKey);
      const value = randomBytes(r, maxValue);
      expect(tree.put(key, value)).toBe(!model.has(hex(key)));
      model.set(hex(key), { key, value });
    } else if (r.chance(0.05)) {
      const key = randomBytes(r, maxKey);
      expect(tree.delete(key)).toBe(model.delete(hex(key)));
    } else {
      const id = r.pick([...model.keys()]);
      expect(tree.delete(model.get(id)!.key)).toBe(true);
      model.delete(id);
    }
    if (step % 50 === 0) {
      tree.verify();
      pager.commit();
    }
  }
  tree.verify();

  const sorted = [...model.values()].sort((a, b) => compareBytes(a.key, b.key));
  for (const { key, value } of sorted) expect(hex(tree.get(key)!)).toBe(hex(value));
  for (let i = 0; i < 40; i++) {
    const low = r.chance(0.2) ? null : randomBytes(r, maxKey);
    const high = r.chance(0.2) ? null : randomBytes(r, maxKey);
    const expected = sorted.filter((e) => (!low || compareBytes(e.key, low) >= 0) && (!high || compareBytes(e.key, high) < 0)).map((e) => hex(e.key));
    for (const reverse of [false, true]) {
      const got: string[] = [];
      const cursor = tree.scan(low, high, reverse);
      while (cursor.next()) got.push(hex(cursor.key));
      expect(got).toEqual(reverse ? [...expected].reverse() : expected);
    }
  }

  // Emptying the tree must give back every page but the root.
  for (const { key } of sorted) tree.delete(key);
  tree.verify();
  expect(tree.info()).toEqual({ entries: 0, leafPages: 1, height: 1 });
  expect(pager.freePages().length).toBe(pager.pageCount - 2);
}

describe('B+ tree', () => {
  it.each([1, 2, 3, 4])('matches a sorted map under random inserts and deletes, small cells (seed %i)', (seed) => churn(seed, 3000, 20, 40));
  it.each([11, 12, 13, 14])('matches a sorted map with keys and values near the size limit (seed %i)', (seed) => churn(seed, 1500, 1000, 14));

  it('packs pages full when keys arrive in order', () => {
    const { tree } = newTree();
    const key = (i: number): Uint8Array => Uint8Array.of(i >> 16, (i >> 8) & 255, i & 255);
    for (let i = 0; i < 20000; i++) tree.put(key(i), new Uint8Array(20));
    tree.verify();
    const { leafPages, height } = tree.info();
    // 29 bytes per entry with its slot: 140 fit in a page.
    expect(leafPages).toBe(Math.ceil(20000 / 140));
    expect(height).toBe(2);
  });

  it('rejects keys that would not leave room for four cells per page', () => {
    const { tree } = newTree();
    expect(() => tree.put(new Uint8Array(1001), new Uint8Array(0))).toThrow(/1000 byte limit/);
  });

  it('picks separators that are short and still divide the two sides', () => {
    const r = new Random(5);
    for (let i = 0; i < 2000; i++) {
      const [a, b] = [randomBytes(r, 30), randomBytes(r, 30)].sort(compareBytes);
      if (compareBytes(a, b) === 0) continue;
      const s = shortestSeparator(a, b);
      expect(compareBytes(a, s)).toBeLessThan(0);
      expect(compareBytes(s, b)).toBeLessThanOrEqual(0);
    }
  });
});

describe('buffer pool', () => {
  it('evicts the least recently used clean page and counts hits and misses', () => {
    const { tree, pager } = newTree(8);
    for (let i = 0; i < 4000; i++) tree.put(Uint8Array.of(i >> 8, i & 255), new Uint8Array(20));
    pager.commit();
    expect(pager.cached).toBeLessThanOrEqual(8);
    const leaves = tree.pages().slice(1);
    for (const id of leaves.slice(0, 8)) pager.get(id);
    const misses = pager.misses;
    pager.get(leaves[0]); // refreshed, so leaves[1] is now the oldest
    expect(pager.misses).toBe(misses);
    pager.get(leaves[9]);
    pager.get(leaves[0]);
    expect(pager.misses).toBe(misses + 1);
    pager.get(leaves[1]);
    expect(pager.misses).toBe(misses + 2);
  });
});
