# Pagewise

A SQL database engine written from scratch in TypeScript, with an explainer that draws the query plan and lights up every B+ tree page a query reads.

**[Open the live demo](https://tripathiabhishek01n.github.io/pagewise/)**

[![CI](https://github.com/tripathiabhishek01n/pagewise/actions/workflows/ci.yml/badge.svg)](https://github.com/tripathiabhishek01n/pagewise/actions/workflows/ci.yml)

![A three-table join in Pagewise: the SQL on the left, the plan as an operator tree on the right with estimated and actual rows and pages](docs/screenshot.png)

The demo has no server. The same engine that runs on Node runs in a Web Worker in your tab, on a generated sample bookshop, and saves to the browser's private file system. The engine itself has no dependencies, including no SQL parser.

## What is interesting

- **Storage.** Tables and indexes are B+ trees over 4 KB slotted pages ([`btree.ts`](src/engine/storage/btree.ts), [`page.ts`](src/engine/storage/page.ts)). Keys use an encoding whose byte order equals SQL order ([`keycodec.ts`](src/engine/storage/keycodec.ts)), so the tree never needs to know about types and a column prefix is a byte prefix.
- **Durability.** Commits go to a write-ahead log with chained checksums ([`wal.ts`](src/engine/storage/wal.ts)). Memory, Node files and the browser share this code through one small file interface ([`file.ts`](src/engine/storage/file.ts)). The tests cut the power at every write, truncate and sync, lose or tear unsynced writes, and check that exactly the committed transactions survive ([`wal.test.ts`](tests/wal.test.ts)).
- **Planning.** The planner builds join orders bottom-up over sets of tables and costs full scans, index scans, index-only scans, hash joins and nested loops with statistics from `ANALYZE` ([`planner.ts`](src/engine/planner.ts), [`selectivity.ts`](src/engine/selectivity.ts)). The demo shows the options it turned down and what they would have cost.
- **Execution.** Operators pull one row at a time and share one array of registers, so a join passes a row on without copying it ([`exec.ts`](src/engine/exec.ts)). Each operator counts its own page reads, which is where the numbers in the plan come from.
- **Checked against SQLite.** Every test run sends 1,200 seeded random queries and 480 random writes to both this engine and `node:sqlite` and requires the same answers, with and without indexes ([`differential.test.ts`](tests/differential.test.ts)).

## Architecture

```mermaid
flowchart TD
  SQL[SQL text] --> Parser[Lexer and Pratt parser]
  Parser --> Binder[Binder: names, types, NULL rules]
  Binder --> Planner[Cost-based planner]
  Stats[(Statistics)] --> Planner
  Planner --> Executor[Streaming operators]
  Executor --> Trees[B+ trees: tables and indexes]
  Trees --> Pager[Pager: LRU buffer pool, transactions]
  Pager --> Store[Page store: write-ahead log and main file]
  Store --> Memory[Memory]
  Store --> Node[Node file]
  Store --> Browser[Browser private file system]
  Executor -. rows and pages per operator .-> Explain[Plan and page view]
```

## Quick start

Needs Node 24 or newer.

```sh
npm install
npm run dev                      # the demo, at http://localhost:4120/pagewise/
npm start -- --sample            # SQL prompt with the sample bookshop, in memory
npm start -- shop.db             # SQL prompt on a file, created if missing
```

In the prompt, `.plan on` prints the plan after each query, `.tree orders` prints the pages of a tree, and `.help` lists the rest.

As a library:

```ts
import { openDatabase } from './src/node/node-file.ts';

const db = openDatabase('shop.db');
db.exec('CREATE TABLE pens (id INTEGER PRIMARY KEY, colour TEXT NOT NULL)');
db.exec('INSERT INTO pens (colour) VALUES (?), (?)', ['blue', 'black']);
db.query('SELECT colour FROM pens WHERE id = ?', [1]); // [{ colour: 'blue' }]
db.close();
```

## Tests

```sh
npm test
npm run typecheck
npm run bench
```

Besides the SQLite comparison and the crash tests, there are B+ tree checks after thousands of random inserts and deletes, parser error positions, planner choices and estimate accuracy, and the command line.

`npm run bench` on a laptop (Ryzen 7 5800H, Node 24) read 91 pages for one customer's orders without an index and 22 with one. It also ran about 20,000 primary key lookups per second, each parsed and planned from text, and 650 synced commits per second. Page counts are the same everywhere; timings are not.

## SQL support

Supported: `CREATE TABLE` (with `PRIMARY KEY`, `UNIQUE`, `NOT NULL`, `DEFAULT`), `CREATE [UNIQUE] INDEX`, `DROP`, `INSERT ... VALUES` and `INSERT ... SELECT`, `UPDATE`, `DELETE`, `SELECT` with `DISTINCT`, `WHERE`, `INNER`, `LEFT` and `CROSS JOIN`, `GROUP BY`, `HAVING`, `ORDER BY`, `LIMIT` and `OFFSET`, `COUNT`, `SUM`, `AVG`, `MIN` and `MAX` (also `DISTINCT`), `CASE`, `CAST`, `LIKE`, `IN`, `BETWEEN`, `IS NULL`, `?` parameters, common scalar functions, `EXPLAIN [ANALYZE]`, `ANALYZE`, `BEGIN`, `COMMIT` and `ROLLBACK`.

Not supported: subqueries, `WITH`, `UNION`, `INTERSECT`, `EXCEPT`, window functions, `RIGHT`, `FULL` and `NATURAL JOIN`, `USING`, foreign keys, `CHECK`, `ALTER TABLE`, views, triggers, `RETURNING`, savepoints, date types and collations. Most of these are recognised and named in the error message.

## Trade-offs and limits

- One connection, one statement at a time. There is no locking between processes, so two of them must not open the same file.
- Changed pages stay in memory until commit, which makes rollback simple but means a transaction must fit in memory. So must sorts, groups and the build side of a hash join.
- Types are strict, unlike SQLite: `INTEGER`, `REAL` and `TEXT`, checked before a query runs. Integers are exact up to 2^53 and an overflow is an error.
- `LIKE`, `UPPER` and `LOWER` ignore case for ASCII letters only, as in SQLite. `LIKE 'abc%'`, `IN` and `OR` do not use an index.
- Only left-deep join orders are considered, for up to 12 tables. The cost constants are reasoned guesses, not calibrated to a disk.
- "Pages read" counts requests to the buffer pool, so a page asked for twice counts twice. The demo says separately how many came from storage.
- An index key can be at most 1,000 bytes. Longer values can be stored, just not indexed.
- Statistics are refreshed only by `ANALYZE`. Row counts are always exact.
- Checksums protect the log, not the main file.

## Licence

[MIT](LICENSE)

## Author

Built by [Abhishek Tripathi](https://tripathiabhishek01n.github.io/).
