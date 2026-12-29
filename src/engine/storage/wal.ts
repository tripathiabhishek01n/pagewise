// Copyright (c) 2026 Abhishek Tripathi. MIT License.
import { crc32 } from './crc32.ts';
import type { BlockFile } from './file.ts';
import { PAGE_SIZE } from './page.ts';

/**
 * Durable page storage: a main file of 4 KB pages plus a write-ahead log.
 *
 * WAL layout
 *   header  magic(4) version(4) salt(4) crc(4)
 *   frame   pageId(4) commit(4) salt(4) crc(4) page(4096)
 *
 * A commit appends one frame per changed page, sets `commit` on the last one,
 * and syncs once. Each frame's CRC is seeded with the previous frame's, so a
 * frame is only believed if every frame before it is intact. Recovery replays
 * the longest valid prefix that ends in a commit frame and ignores the rest.
 *
 * A checkpoint copies the newest version of each page into the main file, syncs
 * it, and only then empties the log. Dying anywhere in between is harmless: the
 * log is still complete and shadows whatever was half written.
 */
const WAL_MAGIC = 0x5057414c; // "PWAL"
const WAL_VERSION = 1;
const WAL_HEADER = 16;
const FRAME_HEADER = 16;
const FRAME_SIZE = FRAME_HEADER + PAGE_SIZE;

export interface RecoveryReport {
  /** Frames replayed from the log when the store was opened. */
  frames: number;
  commits: number;
  /** Bytes after the last valid commit that were ignored. */
  discardedBytes: number;
}

export class PageStore {
  readonly recovery: RecoveryReport;
  readonly #db: BlockFile;
  readonly #wal: BlockFile;
  /** Page id to the byte offset of its newest committed image inside the log. */
  #index = new Map<number, number>();
  #salt = 0;
  #end = 0;
  #crc = 0;
  #needsReset = false;

  constructor(db: BlockFile, wal: BlockFile) {
    this.#db = db;
    this.#wal = wal;
    this.recovery = this.#recover();
  }

  get walFrames(): number {
    return this.#end === 0 ? 0 : (this.#end - WAL_HEADER) / FRAME_SIZE;
  }

  /** Reads the newest committed image of a page. Returns false if it was never written. */
  readPage(id: number, into: Uint8Array): boolean {
    const offset = this.#index.get(id);
    if (offset !== undefined) return this.#wal.read(into, offset) === PAGE_SIZE;
    return this.#db.read(into, id * PAGE_SIZE) === PAGE_SIZE;
  }

  /** Makes a set of page images durable together. In-memory state moves only after the sync. */
  commit(pages: ReadonlyArray<{ id: number; data: Uint8Array }>): void {
    if (pages.length === 0) return;
    if (this.#needsReset) this.#resetLog();
    let end = this.#end;
    let crc = this.#crc;
    let salt = this.#salt;
    if (end === 0) {
      salt = Math.floor(Math.random() * 0xffffffff);
      const header = new Uint8Array(WAL_HEADER);
      const view = new DataView(header.buffer);
      view.setUint32(0, WAL_MAGIC);
      view.setUint32(4, WAL_VERSION);
      view.setUint32(8, salt);
      crc = crc32(header.subarray(0, 12));
      view.setUint32(12, crc);
      this.#wal.write(header, 0);
      end = WAL_HEADER;
    }
    const placed: Array<[number, number]> = [];
    const frame = new Uint8Array(FRAME_SIZE);
    const view = new DataView(frame.buffer);
    pages.forEach((page, i) => {
      view.setUint32(0, page.id);
      view.setUint32(4, i === pages.length - 1 ? 1 : 0);
      view.setUint32(8, salt);
      frame.set(page.data, FRAME_HEADER);
      crc = crc32(frame.subarray(FRAME_HEADER), crc32(frame.subarray(0, 12), crc));
      view.setUint32(12, crc);
      this.#wal.write(frame, end);
      placed.push([page.id, end + FRAME_HEADER]);
      end += FRAME_SIZE;
    });
    this.#wal.sync();
    this.#salt = salt;
    this.#crc = crc;
    this.#end = end;
    for (const [id, offset] of placed) this.#index.set(id, offset);
  }

  /** Moves every logged page into the main file and empties the log. */
  checkpoint(): void {
    if (this.#index.size === 0) return;
    const page = new Uint8Array(PAGE_SIZE);
    for (const [id, offset] of [...this.#index].sort((a, b) => a[0] - b[0])) {
      this.#wal.read(page, offset);
      this.#db.write(page, id * PAGE_SIZE);
    }
    this.#db.sync();
    this.#index.clear();
    this.#end = 0;
    this.#needsReset = true;
    this.#resetLog();
  }

  /**
   * The truncate has its own sync before any new frame is written. Without it a
   * crash could keep the first old frames and lose the later ones, and recovery
   * would replay stale pages over a newer main file.
   */
  #resetLog(): void {
    this.#wal.truncate(0);
    this.#wal.sync();
    this.#needsReset = false;
  }

  close(): void {
    this.#db.close();
    this.#wal.close();
  }

  #recover(): RecoveryReport {
    const size = this.#wal.size();
    const none = { frames: 0, commits: 0, discardedBytes: size };
    const header = new Uint8Array(WAL_HEADER);
    const headerView = new DataView(header.buffer);
    const complete = this.#wal.read(header, 0) === WAL_HEADER;
    if (
      !complete ||
      headerView.getUint32(0) !== WAL_MAGIC ||
      headerView.getUint32(4) !== WAL_VERSION ||
      headerView.getUint32(12) !== crc32(header.subarray(0, 12))
    ) {
      this.#needsReset = size > 0;
      return none;
    }
    const salt = headerView.getUint32(8);
    let crc = headerView.getUint32(12);
    let offset = WAL_HEADER;
    let commits = 0;
    let frames = 0;
    let seen = 0;
    const pending: Array<[number, number]> = [];
    const frame = new Uint8Array(FRAME_SIZE);
    const view = new DataView(frame.buffer);
    while (this.#wal.read(frame, offset) === FRAME_SIZE) {
      if (view.getUint32(8) !== salt) break;
      crc = crc32(frame.subarray(FRAME_HEADER), crc32(frame.subarray(0, 12), crc));
      if (view.getUint32(12) !== crc) break;
      pending.push([view.getUint32(0), offset + FRAME_HEADER]);
      offset += FRAME_SIZE;
      seen++;
      if (view.getUint32(4) === 1) {
        for (const [id, at] of pending) this.#index.set(id, at);
        pending.length = 0;
        commits++;
        frames = seen;
        this.#salt = salt;
        this.#crc = crc;
        this.#end = offset;
      }
    }
    if (commits === 0) {
      this.#needsReset = true;
      return none;
    }
    return { frames, commits, discardedBytes: size - this.#end };
  }
}
