// Copyright (c) 2026 Abhishek Tripathi. MIT License.
import { beforeAll, describe, expect, it } from 'vitest';
import { Database } from '../src/engine/index.ts';
import type { PlanReport } from '../src/engine/index.ts';
import { seedBookshop } from '../src/sample/bookshop.ts';

let db: Database;

beforeAll(() => {
  db = new Database();
  seedBookshop(db);
});

const planOf = (sql: string, on = db): PlanReport => on.exec(sql).at(-1)!.plan!;
const operators = (p: PlanReport): PlanReport[] => [p, ...p.children.flatMap(operators)];
/** Operators from the root down, as "op target". */
const outline = (sql: string, on = db): string[] => operators(planOf(sql, on)).map((o) => (o.target ? `${o.op} ${o.target}` : o.op));
const detail = (p: PlanReport, label: string): string | undefined => p.details.find((d) => d.label === label)?.value;
const pages = (sql: string, on = db): number => operators(planOf(sql, on)).reduce((n, o) => n + (o.actual?.pages ?? 0), 0);

describe('access paths', () => {
  it('uses the primary key for one row and reads only the path to it', () => {
    const sql = 'SELECT title FROM books WHERE id = 700';
    expect(outline(sql)).toEqual(['Key search books']);
    expect(pages(sql)).toBe(2);
  });

  it('uses an index for a few rows and a full scan for many', () => {
    expect(outline("SELECT total FROM orders WHERE ordered_on = '2025-03-03'")).toEqual(['Index scan orders']);
    expect(outline("SELECT total FROM orders WHERE ordered_on >= '2024-02-01'")).toEqual(['Full scan orders']);
  });

  it('turns ranges and mirrored comparisons into index bounds and keeps the rest as a filter', () => {
    const p = planOf("SELECT total FROM orders WHERE '2025-03-04' > ordered_on AND ordered_on >= '2025-03-01' AND quantity > 1");
    expect(detail(p, 'Search')).toBe("orders.ordered_on >= '2025-03-01' AND orders.ordered_on < '2025-03-04'");
    expect(detail(p, 'Filter')).toBe('quantity > 1');
  });

  it('skips the table when the index holds every needed column', () => {
    const sql = 'SELECT COUNT(*) FROM orders WHERE book_id < 30';
    expect(outline(sql)).toEqual(['Aggregate', 'Index-only scan orders']);
  });

  it('matches a multi-column index on a prefix of equalities plus one range', () => {
    const own = new Database();
    own.exec('CREATE TABLE t (a INTEGER, b INTEGER, c INTEGER, d TEXT)');
    own.exec(`INSERT INTO t VALUES ${Array.from({ length: 2000 }, (_, i) => `(${i % 20}, ${i % 50}, ${i}, 'padding padding')`).join(',')}`);
    own.exec('CREATE INDEX t_abc ON t (a, b, c); ANALYZE');
    const search = (where: string): string | undefined => detail(planOf(`SELECT d FROM t WHERE ${where}`, own), 'Search');
    expect(search('b = 3 AND a = 3 AND c > 500')).toBe('t.a = 3 AND t.b = 3 AND t.c > 500');
    expect(search('a = 3 AND b > 40 AND c = 7')).toBe('t.a = 3 AND t.b > 40');
    expect(search('b = 3 AND c = 3')).toBeUndefined();
  });

  it('knows from statistics which values are common', () => {
    const own = new Database();
    own.exec('CREATE TABLE t (kind TEXT, v TEXT)');
    own.exec(`INSERT INTO t VALUES ${Array.from({ length: 3000 }, (_, i) => `('${i % 100 === 0 ? 'rare' : 'common'}', 'padding padding padding')`).join(',')}`);
    own.exec('CREATE INDEX t_kind ON t (kind); ANALYZE');
    expect(outline("SELECT v FROM t WHERE kind = 'rare'", own)).toEqual(['Index scan t']);
    expect(outline("SELECT v FROM t WHERE kind = 'common'", own)).toEqual(['Full scan t']);
  });
});

describe('ordering', () => {
  it('reads an index backwards instead of sorting when LIMIT makes that cheap', () => {
    const sql = 'SELECT id, total FROM orders ORDER BY ordered_on DESC LIMIT 5';
    expect(outline(sql)).toEqual(['Limit 5', 'Index scan orders']);
    expect(pages(sql)).toBeLessThan(20);
    // The costs shown must be the ones that decided, or the choice would look like a mistake.
    const { alternatives } = operators(planOf(sql))[1];
    expect(alternatives.map((a) => [a.label, a.chosen])).toEqual([
      ['Read backwards through orders_date', true],
      ['Scan all of orders, then sort', false],
    ]);
  });

  it('sorts when every row is needed', () => {
    expect(outline('SELECT id, total FROM orders ORDER BY ordered_on DESC')).toEqual(['Sort', 'Full scan orders']);
    expect(outline('SELECT id, total FROM orders ORDER BY total LIMIT 5')).toEqual(['Top 5', 'Full scan orders']);
  });

  it('gets primary key order for free', () => {
    expect(outline('SELECT title FROM books ORDER BY id')).not.toContain('Sort');
  });
});

describe('joins', () => {
  it('drives an index nested loop from the small side, whichever way the query is written', () => {
    const a = "FROM orders o JOIN books b ON b.id = o.book_id WHERE b.id = 7";
    const b = "FROM books b JOIN orders o ON b.id = o.book_id WHERE b.id = 7";
    for (const from of [a, b]) {
      expect(outline(`SELECT o.total ${from}`)).toEqual(['Index nested loop', 'Key search books b', 'Index scan orders o']);
    }
  });

  it('switches to a hash join when most rows take part, building on the smaller input', () => {
    const p = planOf('SELECT c.city, o.total FROM orders o JOIN customers c ON c.id = o.customer_id');
    expect(p.op).toBe('Hash join');
    const [probe, build] = p.children;
    expect([probe.target, build.target]).toEqual(['orders o', 'customers c']);
  });

  it('falls back to a nested loop without an equality, reading the inner table once', () => {
    const p = planOf("SELECT 1 FROM authors a JOIN authors b ON a.born < b.born WHERE a.country = 'Spain' AND b.country = 'Poland'");
    expect(operators(p).map((o) => o.op)).toEqual(['Nested loop', 'Full scan', 'Keep in memory', 'Full scan']);
    expect(operators(p).at(-1)!.actual!.loops).toBe(1);
  });

  it('turns a left join into an inner join only when WHERE rejects the missing rows', () => {
    const left = (where: string): string | undefined => {
      const joins = operators(planOf(`SELECT 1 FROM customers c LEFT JOIN orders o ON o.customer_id = c.id WHERE ${where}`));
      return joins.map((o) => detail(o, 'Type')).find(Boolean);
    };
    expect(left('o.total > 50')).toBeUndefined();
    expect(left('o.id IS NULL')).toBe('left join');
    expect(left('COALESCE(o.total, 0) < 5')).toBe('left join');
  });

  it('picks the best of all join orders it lists', () => {
    const p = planOf("SELECT COUNT(o.total) FROM orders o, books b, authors a WHERE o.book_id = b.id AND b.author_id = a.id AND a.name = 'Uma Rao'");
    const join = operators(p).find((o) => o.alternatives.length > 1)!;
    expect(join.alternatives.filter((x) => x.chosen)).toHaveLength(1);
    expect(join.alternatives[0].chosen).toBe(true);
    expect(join.alternatives.every((x, i, all) => i === 0 || all[i - 1].cost <= x.cost)).toBe(true);
  });
});

describe('estimates', () => {
  it.each([
    'SELECT id FROM orders WHERE book_id = 3',
    "SELECT id FROM orders WHERE status = 'returned'",
    "SELECT id FROM orders WHERE ordered_on BETWEEN '2024-06-01' AND '2024-12-31'",
    'SELECT id FROM books WHERE price < 12',
    "SELECT id FROM customers WHERE city IN ('Mumbai', 'Oslo')",
    "SELECT o.id FROM orders o JOIN books b ON b.id = o.book_id WHERE b.genre = 'Poetry'",
    'SELECT a.id, COUNT(*) FROM authors a JOIN books b ON b.author_id = a.id GROUP BY a.id, a.name',
  ])('are within a factor of two after ANALYZE: %s', (sql) => {
    const { estimated, actual } = planOf(sql);
    const ratio = estimated.rows / actual!.rows;
    expect(ratio).toBeGreaterThan(0.5);
    expect(ratio).toBeLessThan(2);
  });

  it('predicts the exact cost of a full scan', () => {
    const p = planOf('SELECT total FROM orders');
    expect(p.estimated.pages).toBe(p.actual!.pages);
  });
});

it('reads far fewer pages after the right index is added', () => {
  const own = new Database();
  seedBookshop(own);
  const sql = 'SELECT o.id, b.title FROM orders o JOIN books b ON b.id = o.book_id WHERE o.customer_id = 42';
  const before = own.exec(sql)[0];
  own.exec('CREATE INDEX orders_customer ON orders (customer_id)');
  const after = own.exec(sql)[0];
  expect(after.rows.map(String).sort()).toEqual(before.rows.map(String).sort());
  expect(after.rows.length).toBeGreaterThan(0);
  expect(before.io.fetches).toBeGreaterThan(80);
  expect(after.io.fetches).toBeLessThan(30);
});
