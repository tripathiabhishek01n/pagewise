// Copyright (c) 2026 Abhishek Tripathi. MIT License.
import { BTree } from './btree.ts';
import type { Cursor } from './btree.ts';
import { HEADER_SIZE, OVERFLOW, PAGE_SIZE, next, putU16, putU32, setNext, u16, u32 } from './page.ts';
import type { IoSink, Pager } from './pager.ts';

/** Records up to this size are stored in the leaf; longer ones move to a chain of overflow pages. */
const INLINE_LIMIT = 900;
const CHUNK = PAGE_SIZE - HEADER_SIZE;
const INLINE = 0;
const CHAINED = 1;

/** A B+ tree of variable-length records of any size, keyed by short byte strings. */
export class RecordTree {
  readonly tree: BTree;
  readonly #pager: Pager;

  constructor(pager: Pager, tree: BTree) {
    this.#pager = pager;
    this.tree = tree;
  }

  put(key: Uint8Array, record: Uint8Array, sink?: IoSink): void {
    const old = this.tree.get(key, sink);
    if (old) this.#freeChain(old);
    this.tree.put(key, this.#store(record, sink), sink);
  }

  get(key: Uint8Array, sink?: IoSink): Uint8Array | null {
    const stored = this.tree.get(key, sink);
    return stored && this.load(stored, sink);
  }

  delete(key: Uint8Array, sink?: IoSink): boolean {
    const old = this.tree.get(key, sink);
    if (!old) return false;
    this.#freeChain(old);
    return this.tree.delete(key, sink);
  }

  scan(low: Uint8Array | null, high: Uint8Array | null, reverse = false, sink?: IoSink): Cursor {
    return this.tree.scan(low, high, reverse, sink);
  }

  destroy(): void {
    const cursor = this.tree.scan(null, null);
    while (cursor.next()) this.#freeChain(cursor.value);
    this.tree.destroy();
  }

  /** Turns a stored leaf value back into the record, following the overflow chain if there is one. */
  load(stored: Uint8Array, sink?: IoSink): Uint8Array {
    if (stored[0] === INLINE) return stored.subarray(1);
    const out = new Uint8Array(u32(stored, 1));
    let at = 0;
    for (let id = u32(stored, 5); id !== 0; ) {
      const page = this.#pager.get(id, sink);
      const length = u16(page, 2);
      out.set(page.subarray(HEADER_SIZE, HEADER_SIZE + length), at);
      at += length;
      id = next(page);
    }
    return out;
  }

  #store(record: Uint8Array, sink?: IoSink): Uint8Array {
    if (record.length <= INLINE_LIMIT) {
      const out = new Uint8Array(record.length + 1);
      out[0] = INLINE;
      out.set(record, 1);
      return out;
    }
    let following = 0;
    for (let start = Math.floor((record.length - 1) / CHUNK) * CHUNK; start >= 0; start -= CHUNK) {
      const id = this.#pager.allocate(OVERFLOW, 0);
      const page = this.#pager.write(id, sink);
      const chunk = record.subarray(start, start + CHUNK);
      putU16(page, 2, chunk.length);
      setNext(page, following);
      page.set(chunk, HEADER_SIZE);
      following = id;
    }
    const out = new Uint8Array(9);
    out[0] = CHAINED;
    putU32(out, 1, record.length);
    putU32(out, 5, following);
    return out;
  }

  /** Overflow pages owned by one stored value. */
  chain(stored: Uint8Array): number[] {
    const out: number[] = [];
    if (stored[0] === CHAINED) for (let id = u32(stored, 5); id !== 0; id = next(this.#pager.peek(id))) out.push(id);
    return out;
  }

  #freeChain(stored: Uint8Array): void {
    for (const id of this.chain(stored)) this.#pager.free(id);
  }
}
