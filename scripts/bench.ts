// Copyright (c) 2026 Abhishek Tripathi. MIT License.
/**
 * Prints page counts for the demo's index comparison and rough timings.
 * Page counts are exact and repeatable; timings depend on the machine.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { cpus, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Database } from '../src/engine/index.ts';
import { Database as MemoryDatabase } from '../src/engine/index.ts';
import { openDatabase } from '../src/node/node-file.ts';
import { seedBookshop } from '../src/sample/bookshop.ts';
import { Random } from '../src/sample/random.ts';

const rate = (n: number, work: () => void): string => {
  const start = performance.now();
  work();
  return `${Math.round((n / (performance.now() - start)) * 1000).toLocaleString('en-GB')} per second`;
};

console.log(`Node ${process.version}, ${cpus()[0].model.trim()}\n`);

const shop: Database = new MemoryDatabase();
seedBookshop(shop);
const query = `SELECT o.id, o.ordered_on, b.title, o.total FROM orders o JOIN books b ON b.id = o.book_id
  WHERE o.customer_id = 42 ORDER BY o.ordered_on DESC`;
const before = shop.exec(query)[0].io.fetches;
shop.exec('CREATE INDEX orders_customer ON orders (customer_id)');
console.log(`Orders of one customer, joined with books: ${before} pages without an index, ${shop.exec(query)[0].io.fetches} with one`);

const ROWS = 50_000;
const dir = mkdtempSync(join(tmpdir(), 'pagewise-bench-'));
try {
  const db = openDatabase(join(dir, 'bench.db'));
  db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, n INTEGER, s TEXT); CREATE INDEX t_n ON t (n)');
  const r = new Random(1);
  console.log(`Insert ${ROWS.toLocaleString('en-GB')} rows with one index, in one transaction: ${rate(ROWS, () => {
    db.exec('BEGIN');
    for (let i = 0; i < ROWS; i += 100) {
      const values = Array.from({ length: 100 }, () => [r.int(0, 1e6), 'some ordinary text']).flat();
      db.exec(`INSERT INTO t (n, s) VALUES ${Array(100).fill('(?, ?)').join(', ')}`, values);
    }
    db.exec('COMMIT');
  })}`);
  console.log(`Primary key lookups, parsed and planned each time: ${rate(20_000, () => {
    for (let i = 0; i < 20_000; i++) db.exec('SELECT s FROM t WHERE id = ?', [r.int(1, ROWS)]);
  })}`);
  console.log(`Rows read by a filtered full scan: ${rate(ROWS * 10, () => {
    for (let i = 0; i < 10; i++) db.exec("SELECT COUNT(*) FROM t WHERE s LIKE '%zzz%'");
  })}`);
  console.log(`Single-row commits, each synced to disk: ${rate(300, () => {
    for (let i = 0; i < 300; i++) db.exec('INSERT INTO t (n, s) VALUES (1, ?)', ['x']);
  })}`);
  db.close();
} finally {
  rmSync(dir, { recursive: true, force: true });
}
