// Copyright (c) 2026 Abhishek Tripathi. MIT License.
import { closeSync, fsyncSync, fstatSync, ftruncateSync, openSync, readSync, writeSync } from 'node:fs';
import type { BlockFile } from '../engine/index.ts';
import { Database } from '../engine/index.ts';
import type { DatabaseOptions } from '../engine/index.ts';

/** A file on disk. `sync` is fsync, so a returned commit has reached the device. */
export class NodeFile implements BlockFile {
  readonly #fd: number;

  constructor(path: string) {
    // 'a+' would force appends; open for update, creating the file first if needed.
    closeSync(openSync(path, 'a'));
    this.#fd = openSync(path, 'r+');
  }

  read(into: Uint8Array, offset: number): number {
    let done = 0;
    while (done < into.length) {
      const n = readSync(this.#fd, into, done, into.length - done, offset + done);
      if (n === 0) break;
      done += n;
    }
    return done;
  }

  write(from: Uint8Array, offset: number): void {
    let done = 0;
    while (done < from.length) done += writeSync(this.#fd, from, done, from.length - done, offset + done);
  }

  sync(): void {
    fsyncSync(this.#fd);
  }

  size(): number {
    return fstatSync(this.#fd).size;
  }

  truncate(size: number): void {
    ftruncateSync(this.#fd, size);
  }

  close(): void {
    closeSync(this.#fd);
  }
}

/** Opens (or creates) a database file and its `-wal` companion. */
export function openDatabase(path: string, options: Omit<DatabaseOptions, 'files'> = {}): Database {
  return new Database({ ...options, files: { db: new NodeFile(path), wal: new NodeFile(`${path}-wal`) } });
}
