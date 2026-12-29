// Copyright (c) 2026 Abhishek Tripathi. MIT License.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Database, MemoryFile } from '../src/engine/index.ts';
import type { BlockFile } from '../src/engine/index.ts';
import { openDatabase } from '../src/node/node-file.ts';
import { Random } from '../src/sample/random.ts';

class Crash extends Error {}

type Operation = { at: number; bytes: Uint8Array } | { truncate: number };

/**
 * A pair of files that lose power at a chosen operation. As on a real disk,
 * writes that were not synced may survive or vanish independently of each other,
 * and one of them may be torn in the middle.
 */
class FailingDisk {
  readonly #random: Random;
  readonly #files: FailingFile[] = [];
  #left: number;
  operations = 0;
  /** Operation numbers at which a log was emptied. */
  readonly truncates: number[] = [];

  constructor(seed: number, crashAfter: number) {
    this.#random = new Random(seed);
    this.#left = crashAfter;
  }

  file(durable: Uint8Array = new Uint8Array(0)): FailingFile {
    const file = new FailingFile(this, durable);
    this.#files.push(file);
    return file;
  }

  tick(): void {
    this.operations++;
    if (this.#left-- <= 0) throw new Crash('power lost');
  }

  /** What is on each file after the power comes back. */
  survivors(): Uint8Array[] {
    return this.#files.map((f) => f.afterCrash(this.#random));
  }
}

class FailingFile implements BlockFile {
  readonly #disk: FailingDisk;
  readonly #view = new MemoryFile();
  #durable: Uint8Array;
  #pending: Operation[] = [];

  constructor(disk: FailingDisk, durable: Uint8Array) {
    this.#disk = disk;
    this.#durable = durable;
    this.#view.write(durable, 0);
  }

  read(into: Uint8Array, offset: number): number {
    return this.#view.read(into, offset);
  }

  write(from: Uint8Array, offset: number): void {
    // Recorded before the crash check: the write in flight may itself reach the disk.
    this.#pending.push({ at: offset, bytes: from.slice() });
    this.#disk.tick();
    this.#view.write(from, offset);
  }

  truncate(size: number): void {
    this.#pending.push({ truncate: size });
    this.#disk.truncates.push(this.#disk.operations);
    this.#disk.tick();
    this.#view.truncate(size);
  }

  sync(): void {
    this.#disk.tick();
    this.#durable = this.contents();
    this.#pending = [];
  }

  size(): number {
    return this.#view.size();
  }

  close(): void {}

  contents(): Uint8Array {
    const out = new Uint8Array(this.#view.size());
    this.#view.read(out, 0);
    return out;
  }

  afterCrash(random: Random): Uint8Array {
    const file = new MemoryFile();
    file.write(this.#durable, 0);
    for (const op of this.#pending) {
      if (random.chance(0.4)) continue;
      if ('truncate' in op) file.truncate(op.truncate);
      else file.write(random.chance(0.2) ? op.bytes.subarray(0, random.int(0, op.bytes.length)) : op.bytes, op.at);
    }
    const out = new Uint8Array(file.size());
    file.read(out, 0);
    return out;
  }
}

const dump = (db: Database): string =>
  JSON.stringify(db.schema().map((t) => [t.name, t.indexes.map((i) => i.name), db.exec(`SELECT * FROM ${t.name} ORDER BY id`)[0].rows]));

/** Transfers between accounts, with inserts, deletes, an index and long values, so commits vary in size. */
function script(seed: number): string[][] {
  const r = new Random(seed);
  const steps: string[][] = [
    ['CREATE TABLE account (id INTEGER PRIMARY KEY, balance INTEGER, note TEXT)'],
    [`INSERT INTO account VALUES ${Array.from({ length: 40 }, (_, i) => `(${i + 1}, 100, 'n${i}')`).join(', ')}`],
    ['CREATE INDEX account_balance ON account (balance)'],
  ];
  for (let i = 0; i < 24; i++) {
    if (r.chance(0.4)) {
      // Touches a single page, so this commit is a single frame in the log.
      steps.push([`UPDATE account SET note = 'step ${i}' WHERE id = ${r.int(1, 40)}`]);
      continue;
    }
    const amount = r.int(1, 50);
    const transfer = [
      `UPDATE account SET balance = balance - ${amount} WHERE id = ${r.int(1, 20)}`,
      `UPDATE account SET balance = balance + ${amount} WHERE id = ${r.int(21, 40)}`,
    ];
    if (r.chance(0.3)) transfer.push(`INSERT INTO account (balance, note) VALUES (0, '${'x'.repeat(r.int(1, 9000))}')`);
    if (r.chance(0.2)) transfer.push('DELETE FROM account WHERE id > 40');
    steps.push(transfer);
  }
  return steps;
}

function runSteps(db: Database, steps: string[][], committed: (state: string) => void): void {
  for (const step of steps) {
    db.exec('BEGIN');
    for (const sql of step) db.exec(sql);
    db.exec('COMMIT');
    committed(dump(db));
  }
}

const OPTIONS = { poolPages: 8, checkpointFrames: 12 };

describe('crash recovery', () => {
  const steps = script(1);
  const clean = new FailingDisk(0, Infinity);
  const states = ['[]'];
  runSteps(new Database({ files: { db: clean.file(), wal: clean.file() }, ...OPTIONS }), steps, (s) => states.push(s));

  it('exercises commits and checkpoints', () => {
    expect(clean.operations).toBeGreaterThan(100);
    expect(clean.truncates.length).toBeGreaterThan(3);
    expect(new Set(states).size).toBe(states.length);
  });

  it.each([1, 2, 3])('keeps exactly the committed transactions when power fails at any write, truncate or sync (disk seed %i)', (seed) => {
    for (let crashAt = 0; crashAt < clean.operations; crashAt++) {
      const disk = new FailingDisk(seed * 10007 + crashAt, crashAt);
      let done = 0;
      try {
        runSteps(new Database({ files: { db: disk.file(), wal: disk.file() }, ...OPTIONS }), steps, () => done++);
      } catch (e) {
        if (!(e instanceof Crash)) throw e;
      }
      const [db, wal] = disk.survivors();
      const second = new FailingDisk(seed + crashAt, crashAt % 23);
      const files = { db: second.file(db), wal: second.file(wal) };
      let recovered: Database;
      try {
        recovered = new Database({ files, ...OPTIONS });
      } catch (e) {
        if (!(e instanceof Crash)) throw e;
        continue; // Power failed again while creating the file for the first time.
      }
      recovered.verify();
      const state = dump(recovered);
      // The commit being written when the power failed may or may not have made it, but never in part.
      expect([states[done], states[done + 1]], `crash at operation ${crashAt}`).toContain(state);
      const at = states.indexOf(state);

      // Keep working on the recovered files until the power fails a second time.
      let more = 0;
      try {
        runSteps(recovered, steps.slice(at), () => more++);
      } catch (e) {
        if (!(e instanceof Crash)) throw e;
      }
      const [db2, wal2] = second.survivors();
      const again = new FailingDisk(0, Infinity);
      const last = new Database({ files: { db: again.file(db2), wal: again.file(wal2) }, ...OPTIONS });
      last.verify();
      expect([states[at + more], states[at + more + 1]], `second crash after operation ${crashAt}`).toContain(dump(last));
    }
  });
});

describe('emptying the log after a checkpoint', () => {
  it('never lets a surviving piece of the old log hide newer pages', () => {
    // The dangerous case needs an unlucky mix of lost writes, so the moments after each truncate get many more tries.
    const steps = script(2);
    const clean = new FailingDisk(0, Infinity);
    const states = ['[]'];
    runSteps(new Database({ files: { db: clean.file(), wal: clean.file() }, ...OPTIONS }), steps, (s) => states.push(s));
    for (const truncate of clean.truncates) {
      for (let attempt = 0; attempt < 80; attempt++) {
        const disk = new FailingDisk(attempt, truncate + (attempt % 8));
        let done = 0;
        try {
          runSteps(new Database({ files: { db: disk.file(), wal: disk.file() }, ...OPTIONS }), steps, () => done++);
        } catch (e) {
          if (!(e instanceof Crash)) throw e;
        }
        const [db, wal] = disk.survivors();
        const calm = new FailingDisk(0, Infinity);
        const recovered = new Database({ files: { db: calm.file(db), wal: calm.file(wal) }, ...OPTIONS });
        recovered.verify();
        expect([states[done], states[done + 1]], `attempt ${attempt} after truncate ${truncate}`).toContain(dump(recovered));
      }
    }
  });
});

describe('log contents', () => {
  function loggedDatabase(): { db: MemoryFile; wal: MemoryFile } {
    const files = { db: new MemoryFile(), wal: new MemoryFile() };
    const database = new Database({ files });
    database.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
    database.exec("INSERT INTO t VALUES (1, 'one')");
    database.exec("INSERT INTO t VALUES (2, 'two')");
    return files;
  }

  it('drops a commit whose frame was damaged, and everything after it', () => {
    const files = loggedDatabase();
    const last = files.wal.size() - 2000;
    files.wal.write(Uint8Array.of(0xff, 0xff, 0xff), last);
    const db = new Database({ files });
    expect(db.query('SELECT v FROM t')).toEqual([{ v: 'one' }]);
    expect(db.recovery.discardedBytes).toBeGreaterThan(0);
  });

  it('refuses a file that is not a database', () => {
    const file = new MemoryFile();
    file.write(new TextEncoder().encode('hello'.repeat(2000)), 0);
    expect(() => new Database({ files: { db: file, wal: new MemoryFile() } })).toThrow(/not a Pagewise database/);
  });

  it('never writes uncommitted changes to the files', () => {
    const files = loggedDatabase();
    const db = new Database({ files, poolPages: 8 });
    const size = files.wal.size();
    db.exec('BEGIN');
    db.exec(`INSERT INTO t (v) VALUES ${Array.from({ length: 3000 }, () => "('filler filler filler')").join(',')}`);
    expect(files.wal.size()).toBe(size);
    expect(new Database({ files }).query('SELECT COUNT(*) AS n FROM t')).toEqual([{ n: 2 }]);
  });
});

describe('Node files', () => {
  it('persists across processes, with or without a clean close', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pagewise-'));
    try {
      const path = join(dir, 'test.db');
      const first = openDatabase(path);
      first.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
      first.exec("INSERT INTO t (v) VALUES ('kept'), ('é😀')");
      // Copy the files while the database is open: this is what a killed process leaves behind.
      const copy = join(dir, 'copy.db');
      writeFileSync(copy, readFileSync(path));
      writeFileSync(`${copy}-wal`, readFileSync(`${path}-wal`));
      const killed = openDatabase(copy);
      expect(killed.recovery.commits).toBe(3);
      expect(killed.query('SELECT v FROM t ORDER BY id')).toEqual([{ v: 'kept' }, { v: 'é😀' }]);
      killed.close();
      first.close();
      const reopened = openDatabase(path);
      expect(reopened.recovery.frames).toBe(0);
      expect(reopened.query('SELECT COUNT(*) AS n FROM t')).toEqual([{ n: 2 }]);
      reopened.verify();
      reopened.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
