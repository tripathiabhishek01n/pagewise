// Copyright (c) 2026 Abhishek Tripathi. MIT License.
import { describe, expect, it } from 'vitest';
import { Database, SqlError } from '../src/engine/index.ts';
import type { Value } from '../src/engine/index.ts';

const rows = (db: Database, sql: string, params: Value[] = []): Value[][] => db.exec(sql, params).at(-1)!.rows;
const one = (text: string): Value => rows(new Database(), `SELECT ${text}`)[0][0];
const errorOf = (db: Database, sql: string): SqlError => {
  try {
    db.exec(sql);
  } catch (e) {
    if (e instanceof SqlError) return e;
    throw e;
  }
  throw new Error(`Expected an error from: ${sql}`);
};

function shop(): Database {
  const db = new Database();
  db.exec(`
    CREATE TABLE item (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, price REAL DEFAULT 1.5, stock INTEGER);
    INSERT INTO item (name, price, stock) VALUES ('pen', 2, 10), ('ink', 7.5, NULL), ('pad', 4, 0);
  `);
  return db;
}

describe('three-valued logic', () => {
  it.each<[string, Value]>([
    ['NULL = NULL', null], ['NULL <> 1', null], ['NOT NULL', null],
    ['NULL AND 0', 0], ['0 AND NULL', 0], ['NULL AND 1', null],
    ['NULL OR 1', 1], ['1 OR NULL', 1], ['NULL OR 0', null],
    ['1 IN (1, NULL)', 1], ['2 IN (1, NULL)', null], ['2 NOT IN (1, NULL)', null], ['NULL IN (1)', null], ['2 NOT IN (1)', 1],
    ['NULL BETWEEN 1 AND 2', null], ['5 BETWEEN NULL AND 2', 0], ['1 BETWEEN NULL AND 2', null], ['5 NOT BETWEEN NULL AND 2', 1],
    ["NULL LIKE '%'", null], ['NULL IS NULL', 1], ['0 IS NOT NULL', 1], ['CASE WHEN NULL THEN 1 ELSE 2 END', 2],
    ['COALESCE(NULL, NULL, 3)', 3], ["NULL || 'a'", null], ['1 + NULL', null],
  ])('%s is %s', (text, expected) => expect(one(text)).toBe(expected));
});

describe('types', () => {
  it.each<[string, Value]>([
    ['7 / 2', 3], ['-7 / 2', -3], ['7.0 / 2', 3.5], ['7 / 0', null], ['-7 % 3', -1],
    ['9007199254740991 / 9007199254740990', 1], ['CAST(3.9 AS INTEGER)', 3], ["CAST(' 42abc' AS INTEGER)", 42], ['CAST(3.0 AS TEXT)', '3.0'],
    ["1.0 || ''", '1.0'], ['ROUND(2.5)', 3], ['ROUND(3.14159, 2)', 3.14],
  ])('%s is %s', (text, expected) => expect(one(text)).toBe(expected));

  it('reports overflow instead of losing precision', () => {
    expect(() => one('9007199254740991 + 1')).toThrow(/outside the supported range/);
  });

  it('keeps a real column real even when the values are whole', () => {
    const db = shop();
    expect(rows(db, "SELECT price / 8 FROM item WHERE name = 'pad'")).toEqual([[0.5]]);
    expect(db.exec('SELECT price, stock, name FROM item')[0].columns.map((c) => c.type)).toEqual(['REAL', 'INTEGER', 'TEXT']);
  });
});

describe('errors name the problem, the place and a likely fix', () => {
  it.each([
    ['SELECT nme FROM item', 8, 'no column named "nme"; did you mean name?'],
    ['SELECT * FROM itme', 15, 'did you mean item?'],
    ['SELECT i.stok FROM item i', 8, 'did you mean stock?'],
    ['SELECT x.id FROM item i', 8, '"x" is not a table in this query'],
    ['SELECT id FROM item a JOIN item b ON a.id = b.id', 8, 'ambiguous; write a.id or b.id'],
    ['SELECT * FROM item, item', 21, 'used twice'],
    ["SELECT * FROM item WHERE price > 'a'", 26, 'Cannot compare REAL with TEXT'],
    ['SELECT name + 1 FROM item', 8, 'needs a number'],
    ['SELECT * FROM item WHERE name', 26, 'a condition is needed'],
    ['SELECT name, COUNT(*) FROM item', 8, 'must be in GROUP BY'],
    ['SELECT id FROM item WHERE COUNT(*) > 1', 27, 'cannot be used in WHERE'],
    ['SELECT SUM(COUNT(*)) FROM item', 12, 'another aggregate'],
    ['SELECT LENGHT(name) FROM item', 8, 'did you mean LENGTH?'],
    ['SELECT id FROM item ORDER BY 3', 30, 'position 3 is not in the select list'],
    ['SELECT DISTINCT name FROM item ORDER BY price', 41, 'With DISTINCT'],
    ['SELECT id FROM item LIMIT -1', 27, 'cannot be negative'],
    ['INSERT INTO item (name) VALUES (1)', 33, 'Column name is TEXT, but this is INTEGER'],
    ["INSERT INTO item VALUES (1, 'x')", 26, 'needs 4 values here, but got 2'],
    ['UPDATE item SET stock = 1.5', 25, 'use CAST or ROUND'],
    ['CREATE TABLE item (a INTEGER)', 14, 'already exists'],
    ['CREATE TABLE t (a INTEGER, A TEXT)', 28, 'defined twice'],
    ['CREATE INDEX i ON item (colour)', 25, 'no column "colour"'],
    ['SELECT a.id FROM item a JOIN item b ON a.id = c.id JOIN item c ON 1', 47, 'joined later'],
  ])('%s', (sql, column, message) => {
    const e = errorOf(shop(), sql);
    expect(e.message).toContain(message);
    expect([e.line, e.column]).toEqual([1, column]);
  });
});

describe('constraints', () => {
  it('enforces NOT NULL, UNIQUE and primary keys, and leaves nothing behind', () => {
    const db = shop();
    expect(errorOf(db, 'INSERT INTO item (name) VALUES (NULL)').message).toContain('item.name cannot be NULL');
    expect(errorOf(db, "INSERT INTO item (name) VALUES ('new'), ('pen')").message).toContain("Duplicate value 'pen' for unique item.name");
    expect(errorOf(db, "INSERT INTO item (id, name) VALUES (2, 'z')").message).toContain('Duplicate value 2 for unique item.id');
    expect(errorOf(db, "UPDATE item SET name = 'same'").message).toContain('Duplicate');
    expect(rows(db, 'SELECT name FROM item ORDER BY id')).toEqual([['pen'], ['ink'], ['pad']]);
    db.verify();
  });

  it('allows many NULLs in a unique column and applies defaults', () => {
    const db = new Database();
    db.exec("CREATE TABLE t (a INTEGER UNIQUE, b TEXT DEFAULT 'none')");
    db.exec('INSERT INTO t (a) VALUES (NULL), (NULL), (1)');
    expect(rows(db, 'SELECT a, b FROM t ORDER BY a')).toEqual([[null, 'none'], [null, 'none'], [1, 'none']]);
  });

  it('supports composite and text primary keys', () => {
    const db = new Database();
    db.exec('CREATE TABLE t (a TEXT, b INTEGER, PRIMARY KEY (a, b))');
    db.exec("INSERT INTO t VALUES ('x', 1), ('x', 2)");
    expect(errorOf(db, "INSERT INTO t VALUES ('x', 2)").message).toContain("Duplicate value 'x', 2 for unique t.a, t.b");
    expect(errorOf(db, "INSERT INTO t VALUES ('x', NULL)").message).toContain('cannot be NULL');
    expect(errorOf(db, 'DROP INDEX t_a_b_key').message).toContain('cannot be dropped');
  });

  it('refuses a unique index over existing duplicates', () => {
    const db = shop();
    db.exec("INSERT INTO item (name, stock) VALUES ('cap', 10)");
    expect(errorOf(db, 'CREATE UNIQUE INDEX s ON item (stock)').message).toContain('10 appears more than once');
    db.exec('CREATE UNIQUE INDEX s ON item (price)');
    db.verify();
  });
});

describe('transactions', () => {
  it('rolls back data, schema and indexes together', () => {
    const db = shop();
    db.exec("BEGIN; CREATE TABLE extra (a INTEGER); INSERT INTO extra VALUES (1); CREATE INDEX i ON item (stock); DELETE FROM item; ROLLBACK");
    expect(db.schema().map((t) => [t.name, t.rows, t.indexes.length])).toEqual([['item', 3, 1]]);
    db.verify();
  });

  it('undoes only the failing statement and keeps the transaction open', () => {
    const db = shop();
    db.exec("BEGIN; INSERT INTO item (name) VALUES ('one')");
    errorOf(db, "INSERT INTO item (name) VALUES ('two'), ('one')");
    expect(db.inTransaction).toBe(true);
    db.exec("INSERT INTO item (name) VALUES ('three'); COMMIT");
    expect(rows(db, 'SELECT name FROM item WHERE id > 3 ORDER BY id')).toEqual([['one'], ['three']]);
    db.verify();
  });

  it('rejects nested BEGIN and stray COMMIT or ROLLBACK', () => {
    const db = shop();
    expect(errorOf(db, 'COMMIT').message).toContain('no open transaction');
    expect(errorOf(db, 'ROLLBACK').message).toContain('no open transaction');
    db.exec('BEGIN');
    expect(errorOf(db, 'BEGIN').message).toContain('already open');
  });
});

describe('statements', () => {
  it('does not revisit rows that an update moves within the index being scanned', () => {
    const db = new Database();
    db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, n INTEGER); CREATE INDEX t_n ON t (n)');
    db.exec(`INSERT INTO t (n) VALUES ${Array.from({ length: 500 }, (_, i) => `(${i})`).join(',')}`);
    db.exec('ANALYZE');
    expect(db.exec('UPDATE t SET n = n + 100 WHERE n >= 495')[0].changes).toBe(5);
    expect(rows(db, 'SELECT MAX(n), COUNT(*) FROM t')).toEqual([[599, 500]]);
  });

  it('stores long values in overflow pages and frees them again', () => {
    const db = new Database();
    db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, body TEXT)');
    const long = 'é'.repeat(50_000);
    db.exec('INSERT INTO t VALUES (1, ?)', [long]);
    expect(rows(db, 'SELECT body FROM t')[0][0]).toBe(long);
    const { pages } = db.storage;
    db.exec("UPDATE t SET body = 'short'");
    db.exec('INSERT INTO t VALUES (2, ?)', [long]);
    expect(db.storage.pages).toBe(pages);
    db.exec('DROP TABLE t');
    db.verify();
  });

  it('binds parameters as values, never as SQL', () => {
    const db = shop();
    const evil = "x'; DROP TABLE item; --";
    db.exec('INSERT INTO item (name, stock) VALUES (?, ?)', [evil, 5]);
    expect(rows(db, 'SELECT stock FROM item WHERE name = ?', [evil])).toEqual([[5]]);
    expect(errorOf(db, 'SELECT ?').message).toContain('No value was given for parameter 1');
  });

  it('handles empty input to aggregates, with and without GROUP BY', () => {
    const db = shop();
    expect(rows(db, 'SELECT COUNT(*), SUM(stock), AVG(price), MIN(name) FROM item WHERE id > 9')).toEqual([[0, null, null, null]]);
    expect(rows(db, 'SELECT stock, COUNT(*) FROM item WHERE id > 9 GROUP BY stock')).toEqual([]);
  });

  it('lets GROUP BY, HAVING and ORDER BY use aliases and positions', () => {
    const db = shop();
    db.exec("INSERT INTO item (name, stock) VALUES ('cap', 10)");
    expect(rows(db, 'SELECT stock AS level, COUNT(*) AS n FROM item GROUP BY level HAVING n > 1')).toEqual([[10, 2]]);
    expect(rows(db, 'SELECT name, price * 2 AS twice FROM item ORDER BY twice DESC, 1 LIMIT 2')).toEqual([['ink', 15], ['pad', 8]]);
  });

  it('explains without running, and explains with real numbers after ANALYZE', () => {
    const db = shop();
    expect(rows(db, 'EXPLAIN DELETE FROM item WHERE id = 1').flat().join('\n')).toMatch(/Delete on item[\s\S]*Key search on item/);
    expect(rows(db, 'SELECT COUNT(*) FROM item')).toEqual([[3]]);
    expect(rows(db, 'EXPLAIN ANALYZE SELECT * FROM item').flat()[0]).toMatch(/Full scan on item {2}\(rows 3 est, 3 actual; pages 1 est, 1 actual\)/);
  });

  it('handles names from Object.prototype like any other name', () => {
    const db = new Database();
    db.exec('CREATE TABLE constructor (toString INTEGER, "__proto__" TEXT)');
    db.exec("INSERT INTO constructor VALUES (1, 'a')");
    expect(rows(db, 'SELECT toString, "__proto__" FROM constructor')).toEqual([[1, 'a']]);
    expect(errorOf(db, 'SELECT hasOwnProperty(1)').message).toContain('no function named');
  });
});
