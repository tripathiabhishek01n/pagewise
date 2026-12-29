// Copyright (c) 2026 Abhishek Tripathi. MIT License.
/**
 * The only thing the engine asks of a host: a random-access byte file with an
 * explicit durability barrier. Memory, Node files and the browser's private
 * file system all implement it, so the page store and the write-ahead log are
 * the same code everywhere.
 */
export interface BlockFile {
  /** Fills `into` from `offset`; returns the number of bytes that existed. */
  read(into: Uint8Array, offset: number): number;
  write(from: Uint8Array, offset: number): void;
  /** Returns only when every earlier write and truncate is durable. */
  sync(): void;
  size(): number;
  truncate(size: number): void;
  close(): void;
}

export class MemoryFile implements BlockFile {
  #bytes = new Uint8Array(0);
  #size = 0;

  read(into: Uint8Array, offset: number): number {
    const n = Math.max(0, Math.min(into.length, this.#size - offset));
    if (n > 0) into.set(this.#bytes.subarray(offset, offset + n));
    return n;
  }

  write(from: Uint8Array, offset: number): void {
    const end = offset + from.length;
    if (end > this.#bytes.length) {
      const grown = new Uint8Array(Math.max(end, this.#bytes.length * 2, 1 << 16));
      grown.set(this.#bytes.subarray(0, this.#size));
      this.#bytes = grown;
    }
    this.#bytes.set(from, offset);
    this.#size = Math.max(this.#size, end);
  }

  sync(): void {}

  size(): number {
    return this.#size;
  }

  truncate(size: number): void {
    if (size < this.#size) this.#bytes.fill(0, size, this.#size);
    this.#size = size;
  }

  close(): void {}
}
