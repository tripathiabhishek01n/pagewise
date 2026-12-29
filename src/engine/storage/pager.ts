// Copyright (c) 2026 Abhishek Tripathi. MIT License.
import { FREE, PAGE_SIZE, format, next, putU32, setNext, u32 } from './page.ts';
import type { PageStore } from './wal.ts';

/** Where one plan operator's page accesses are recorded. */
export class IoSink {
  /** Page fetches, counting a page again each time it is asked for. */
  fetches = 0;
  /** Fetches that were not in the buffer pool and went to storage. */
  misses = 0;
  /** Page id to number of fetches. */
  readonly touched = new Map<number, number>();
}

interface Frame {
  data: Uint8Array;
  dirty: boolean;
}

interface UndoImage {
  data: Uint8Array | null;
  dirty: boolean;
}

const MAGIC = 'PAGEWISE';
const FORMAT_VERSION = 1;
const META = 0;
const AT_VERSION = 8;
const AT_PAGE_SIZE = 12;
const AT_PAGE_COUNT = 16;
const AT_FREE_HEAD = 20;

/**
 * Buffer pool and transaction boundary.
 *
 * Clean pages are evicted least-recently-used first. Changed pages stay in
 * memory until commit ("no steal"), so rolling back is simply dropping them:
 * the committed image is still in the log or the main file.
 *
 * Inside a transaction every statement also keeps before-images of the pages it
 * changes, so a statement that fails half way undoes only itself.
 */
export class Pager {
  hits = 0;
  misses = 0;
  readonly capacity: number;
  readonly store: PageStore;
  readonly #checkpointFrames: number;
  /** Map iteration order doubles as the recency list: oldest first. */
  #frames = new Map<number, Frame>();
  #dirty = new Set<number>();
  #undo: Map<number, UndoImage> | null = null;

  constructor(store: PageStore, capacity: number, checkpointFrames: number) {
    this.store = store;
    this.capacity = Math.max(8, capacity);
    this.#checkpointFrames = checkpointFrames;
  }

  /** Opens an existing file or formats an empty one. Returns true if it was new. */
  initialise(): boolean {
    const page = new Uint8Array(PAGE_SIZE);
    if (this.store.readPage(META, page)) {
      if (String.fromCharCode(...page.subarray(0, 8)) !== MAGIC) throw new Error('This file is not a Pagewise database.');
      if (u32(page, AT_VERSION) !== FORMAT_VERSION || u32(page, AT_PAGE_SIZE) !== PAGE_SIZE) {
        throw new Error('This database was written by an incompatible version of Pagewise.');
      }
      return false;
    }
    for (let i = 0; i < 8; i++) page[i] = MAGIC.charCodeAt(i);
    putU32(page, AT_VERSION, FORMAT_VERSION);
    putU32(page, AT_PAGE_SIZE, PAGE_SIZE);
    putU32(page, AT_PAGE_COUNT, 1);
    this.#frames.set(META, { data: page, dirty: true });
    this.#dirty.add(META);
    return true;
  }

  get pageCount(): number {
    return u32(this.get(META), AT_PAGE_COUNT);
  }

  get cached(): number {
    return this.#frames.size;
  }

  get(id: number, sink?: IoSink): Uint8Array {
    let frame = this.#frames.get(id);
    if (frame) {
      this.hits++;
      this.#frames.delete(id);
      this.#frames.set(id, frame);
    } else {
      this.misses++;
      if (sink) sink.misses++;
      const data = new Uint8Array(PAGE_SIZE);
      if (!this.store.readPage(id, data)) throw new Error(`Page ${id} is missing from storage; the file is damaged.`);
      frame = { data, dirty: false };
      this.#frames.set(id, frame);
      this.#evict();
    }
    if (sink) {
      sink.fetches++;
      sink.touched.set(id, (sink.touched.get(id) ?? 0) + 1);
    }
    return frame.data;
  }

  /** Reads a page for inspection without touching counters or recency. */
  peek(id: number): Uint8Array {
    const frame = this.#frames.get(id);
    if (frame) return frame.data;
    const data = new Uint8Array(PAGE_SIZE);
    if (!this.store.readPage(id, data)) throw new Error(`Page ${id} is missing from storage; the file is damaged.`);
    return data;
  }

  /** Fetches a page that is about to be modified. */
  write(id: number, sink?: IoSink): Uint8Array {
    const data = this.get(id, sink);
    this.#markDirty(id);
    return data;
  }

  allocate(type: number, level: number): number {
    const meta = this.write(META);
    const head = u32(meta, AT_FREE_HEAD);
    if (head !== 0) {
      const data = this.write(head);
      putU32(meta, AT_FREE_HEAD, next(data));
      format(data, type, level);
      return head;
    }
    const id = u32(meta, AT_PAGE_COUNT);
    putU32(meta, AT_PAGE_COUNT, id + 1);
    if (this.#undo && !this.#undo.has(id)) this.#undo.set(id, { data: null, dirty: false });
    const data = new Uint8Array(PAGE_SIZE);
    format(data, type, level);
    this.#frames.set(id, { data, dirty: true });
    this.#dirty.add(id);
    this.#evict();
    return id;
  }

  free(id: number): void {
    const data = this.write(id);
    const meta = this.write(META);
    format(data, FREE, 0);
    setNext(data, u32(meta, AT_FREE_HEAD));
    putU32(meta, AT_FREE_HEAD, id);
  }

  freePages(): number[] {
    const out: number[] = [];
    for (let id = u32(this.peek(META), AT_FREE_HEAD); id !== 0; id = next(this.peek(id))) out.push(id);
    return out;
  }

  beginStatement(): void {
    this.#undo = new Map();
  }

  endStatement(): void {
    this.#undo = null;
  }

  rollbackStatement(): void {
    if (!this.#undo) return;
    for (const [id, image] of this.#undo) {
      if (image.data === null) {
        this.#frames.delete(id);
        this.#dirty.delete(id);
      } else {
        this.#frames.set(id, { data: image.data, dirty: image.dirty });
        if (!image.dirty) this.#dirty.delete(id);
      }
    }
    this.#undo = null;
  }

  commit(): void {
    if (this.#dirty.size === 0) return;
    const pages = [...this.#dirty].map((id) => ({ id, data: this.#frame(id).data }));
    this.store.commit(pages);
    for (const id of this.#dirty) this.#frame(id).dirty = false;
    this.#dirty.clear();
    this.#evict();
    if (this.store.walFrames >= this.#checkpointFrames) {
      try {
        this.store.checkpoint();
      } catch {
        // The commit is already durable in the log. The next commit tries again.
      }
    }
  }

  rollback(): void {
    for (const id of this.#dirty) this.#frames.delete(id);
    this.#dirty.clear();
    this.#undo = null;
  }

  #frame(id: number): Frame {
    const frame = this.#frames.get(id);
    if (!frame) throw new Error(`Changed page ${id} left the buffer pool before commit.`);
    return frame;
  }

  #markDirty(id: number): void {
    const frame = this.#frame(id);
    if (this.#undo && !this.#undo.has(id)) this.#undo.set(id, { data: frame.data.slice(), dirty: frame.dirty });
    frame.dirty = true;
    this.#dirty.add(id);
  }

  #evict(): void {
    if (this.#frames.size <= this.capacity) return;
    // The newest frame is the one the caller is about to use, so it is never a victim.
    let candidates = this.#frames.size - 1;
    for (const [id, frame] of this.#frames) {
      if (this.#frames.size <= this.capacity || candidates-- <= 0) return;
      if (!frame.dirty) this.#frames.delete(id);
    }
  }
}
