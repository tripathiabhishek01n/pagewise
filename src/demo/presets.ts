// Copyright (c) 2026 Abhishek Tripathi. MIT License.
export interface Preset {
  id: string;
  title: string;
  /** What to look for in the plan. */
  note: string;
  sql: string;
  /** Set for the preset that runs its query without and then with an index. */
  compare?: { dropIndex: string; createIndex: string };
}

export const PRESETS: Preset[] = [
  {
    id: 'join',
    title: 'Best-selling authors',
    note: 'Three tables, two hash joins. The books table is never opened: its index already holds both columns the query needs.',
    sql: `SELECT a.name AS author,
       COUNT(*) AS orders,
       SUM(o.total) AS revenue
FROM authors a
JOIN books b ON b.author_id = a.id
JOIN orders o ON o.book_id = b.id
WHERE a.country = 'India'
  AND o.ordered_on >= '2025-07-01'
GROUP BY a.id, a.name
ORDER BY revenue DESC
LIMIT 10;`,
  },
  {
    id: 'index',
    title: 'Adding an index',
    note: 'The same query twice: first with no index on orders.customer_id, then with one.',
    sql: `SELECT o.id, o.ordered_on, b.title, o.total
FROM orders o
JOIN books b ON b.id = o.book_id
WHERE o.customer_id = 42
ORDER BY o.ordered_on DESC;`,
    compare: {
      dropIndex: 'DROP INDEX IF EXISTS orders_customer',
      createIndex: 'CREATE INDEX orders_customer ON orders (customer_id)',
    },
  },
  {
    id: 'latest',
    title: 'Latest orders',
    note: 'No sort at all. The date index is read backwards and LIMIT stops it after a few rows.',
    sql: `SELECT id, ordered_on, status, total
FROM orders
ORDER BY ordered_on DESC
LIMIT 12;`,
  },
  {
    id: 'missing',
    title: 'Customers, no orders',
    note: 'A left join keeps customers without a match, and IS NULL then selects exactly those.',
    sql: `SELECT c.id, c.name, c.city, c.joined_on
FROM customers c
LEFT JOIN orders o ON o.customer_id = c.id
WHERE o.id IS NULL
ORDER BY c.name;`,
  },
  {
    id: 'choice',
    title: 'Index not worth it',
    note: 'One query, two dates. For the last three days the index reads fewer pages; for most of the table, one full scan is cheaper.',
    sql: `SELECT COUNT(DISTINCT customer_id) AS customers
FROM orders WHERE ordered_on >= '2025-12-29';

SELECT COUNT(DISTINCT customer_id) AS customers
FROM orders WHERE ordered_on >= '2024-03-01';`,
  },
  {
    id: 'rollback',
    title: 'Roll back a delete',
    note: 'The deletes rewrite table and index pages in memory. ROLLBACK drops those pages, and the committed ones are still there.',
    sql: `BEGIN;
DELETE FROM orders WHERE status = 'cancelled';
SELECT status, COUNT(*) AS orders FROM orders GROUP BY status;
ROLLBACK;
SELECT status, COUNT(*) AS orders FROM orders GROUP BY status;`,
  },
];
