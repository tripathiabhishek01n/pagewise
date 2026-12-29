// Copyright (c) 2026 Abhishek Tripathi. MIT License.
import type { BlockFile } from '../engine/index.ts';

/** The part of FileSystemSyncAccessHandle used here; it exists only inside workers. */
interface SyncHandle {
  read(into: Uint8Array, options: { at: number }): number;
  write(from: Uint8Array, options: { at: number }): number;
  flush(): void;
  getSize(): number;
  truncate(size: number): void;
  close(): void;
}

/**
 * A file in the browser's origin private file system. Its worker-only
 * synchronous handle has the same shape as a file descriptor, so the engine's
 * log and recovery run here exactly as they do on Node.
 */
export class OpfsFile implements BlockFile {
  readonly #handle: SyncHandle;

  private constructor(handle: SyncHandle) {
    this.#handle = handle;
  }

  static async open(name: string, patienceMs: number): Promise<OpfsFile> {
    const root = await navigator.storage.getDirectory();
    const file = (await root.getFileHandle(name, { create: true })) as unknown as { createSyncAccessHandle(): Promise<SyncHandle> };
    const deadline = performance.now() + patienceMs;
    for (;;) {
      try {
        return new OpfsFile(await file.createSyncAccessHandle());
      } catch (e) {
        if (performance.now() > deadline) throw e;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
  }

  read(into: Uint8Array, offset: number): number {
    return this.#handle.read(into, { at: offset });
  }

  write(from: Uint8Array, offset: number): void {
    if (this.#handle.write(from, { at: offset }) !== from.length) throw new Error('The browser is out of storage space.');
  }

  sync(): void {
    this.#handle.flush();
  }

  size(): number {
    return this.#handle.getSize();
  }

  truncate(size: number): void {
    this.#handle.truncate(size);
  }

  close(): void {
    this.#handle.close();
  }
}
