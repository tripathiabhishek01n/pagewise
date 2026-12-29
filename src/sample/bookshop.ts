// Copyright (c) 2026 Abhishek Tripathi. MIT License.
import type { Database, Value } from '../engine/index.ts';
import { Random } from './random.ts';

/**
 * An invented online bookshop. Every name, title and order is generated from a
 * fixed seed; none of it describes real people, books or sales.
 */
const FIRST = 'Aarav Ada Amara Anika Bruno Carla Chidi Clara Daniel Devika Elena Emeka Farah Felix Grace Hana Hugo Ines Isla Ivan Jonas Kavya Kofi Lena Leo Lina Mateo Maya Mira Nadia Nikhil Noor Omar Paula Priya Rafael Rohan Rosa Sana Sofia Tariq Tomas Uma Vera Wanjiru Yara Yusuf Zoe'.split(' ');
const LAST = 'Abara Banerjee Becker Castillo Chen Costa Dubois Eze Fischer Garcia Haddad Hansen Iyer Jensen Kapoor Kimani Kowalski Lindqvist Mehta Moreau Mwangi Nair Novak Okafor Olsen Park Pereira Qureshi Rao Rossi Sato Schmidt Shah Silva Tanaka Varga Verma Weber Yilmaz Zhang'.split(' ');
const COUNTRIES = ['India', 'India', 'India', 'United Kingdom', 'United Kingdom', 'United States', 'United States', 'United States', 'Nigeria', 'Japan', 'Brazil', 'Germany', 'France', 'Kenya', 'Poland', 'Spain'];
const CITIES = ['Mumbai', 'Mumbai', 'Mumbai', 'Delhi', 'Delhi', 'Bengaluru', 'Bengaluru', 'Pune', 'Kolkata', 'London', 'London', 'New York', 'Lagos', 'Berlin', 'Tokyo', 'Paris', 'Nairobi', 'Toronto', 'Lisbon', 'Oslo'];
const GENRES = ['Fiction', 'Fiction', 'Fiction', 'Mystery', 'Mystery', 'Science', 'History', 'Travel', 'Poetry', 'Cooking'];
const ADJECTIVES = 'Quiet Last Hidden Paper Northern Salt Second Glass Borrowed Early Distant Crooked Golden Winter Narrow Broken Silent Copper Open Little'.split(' ');
const NOUNS = 'Harbour Orchard Letters River Atlas Garden Lantern Station Archive Monsoon Bridge Kitchen Mountain Clock Island Library Tide Window Road Season'.split(' ');
const PLACES = 'Lisbon Kochi Tangier Bergen Kyoto Jaipur Oaxaca Galway Zanzibar Trieste Shimla Valparaiso'.split(' ');

export const SAMPLE_SIZES = { authors: 240, books: 1200, customers: 900, orders: 6000 };

const SCHEMA = `
CREATE TABLE authors (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  country TEXT NOT NULL,
  born INTEGER
);
CREATE TABLE books (
  id INTEGER PRIMARY KEY,
  title TEXT NOT NULL,
  author_id INTEGER NOT NULL,
  genre TEXT NOT NULL,
  price REAL NOT NULL,
  published INTEGER NOT NULL
);
CREATE TABLE customers (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  city TEXT NOT NULL,
  joined_on TEXT NOT NULL
);
CREATE TABLE orders (
  id INTEGER PRIMARY KEY,
  customer_id INTEGER NOT NULL,
  book_id INTEGER NOT NULL,
  quantity INTEGER NOT NULL,
  total REAL NOT NULL,
  status TEXT NOT NULL,
  ordered_on TEXT NOT NULL
);`;

const INDEXES = `
CREATE INDEX books_author ON books (author_id);
CREATE INDEX orders_book ON orders (book_id);
CREATE INDEX orders_date ON orders (ordered_on);
ANALYZE;`;

/** Creates and fills the four tables in one transaction. */
export function seedBookshop(db: Database): void {
  const r = new Random(20260114);
  const { authors, books, customers, orders } = SAMPLE_SIZES;
  const person = (): string => `${r.pick(FIRST)} ${r.pick(LAST)}`;
  const range = <T>(n: number, make: (id: number) => T): T[] => Array.from({ length: n }, (_, i) => make(i + 1));
  const day = (from: number, to: number): string => new Date(Date.UTC(2024, 0, 1) + r.int(from, to) * 86_400_000).toISOString().slice(0, 10);
  // Squaring a uniform number favours low ids, so some books and customers are much busier than others.
  const skewed = (n: number): number => 1 + Math.floor(r.next() ** 2 * n);

  db.exec('BEGIN');
  db.exec(SCHEMA);
  insert(db, 'authors', range(authors, (id) => [id, person(), r.pick(COUNTRIES), r.chance(0.08) ? null : r.int(1931, 1996)]));
  const prices: number[] = [];
  insert(
    db,
    'books',
    range(books, (id) => {
      prices[id] = r.int(20, 160) / 4;
      const title = r.pick([
        () => `The ${r.pick(ADJECTIVES)} ${r.pick(NOUNS)}`,
        () => `${r.pick(NOUNS)} of ${r.pick(PLACES)}`,
        () => withArticle(`${r.pick(NOUNS)} in ${r.pick(PLACES)}`),
        () => `${r.pick(ADJECTIVES)} ${r.pick(NOUNS)}`,
      ])();
      return [id, title, r.int(1, authors), r.pick(GENRES), prices[id], r.int(1968, 2025)];
    }),
  );
  insert(db, 'customers', range(customers, (id) => [id, person(), r.pick(CITIES), day(0, 700)]));
  const dates = range(orders, () => day(0, 730)).sort();
  insert(
    db,
    'orders',
    range(orders, (id) => {
      const book = skewed(books);
      const quantity = r.chance(0.8) ? 1 : r.int(2, 4);
      const status = r.chance(0.86) ? 'delivered' : r.pick(['shipped', 'returned', 'cancelled']);
      return [id, 1 + ((skewed(customers) * 7) % customers), book, quantity, quantity * prices[book], status, dates[id - 1]];
    }),
  );
  db.exec(INDEXES);
  db.exec('COMMIT');
}

const withArticle = (s: string): string => `${/^[AEIOU]/.test(s) ? 'An' : 'A'} ${s}`;

function insert(db: Database, table: string, rows: Value[][]): void {
  const BATCH = 200;
  for (let i = 0; i < rows.length; i += BATCH) {
    const batch = rows.slice(i, i + BATCH);
    const placeholders = batch.map((row) => `(${row.map(() => '?').join(', ')})`).join(', ');
    db.exec(`INSERT INTO ${table} VALUES ${placeholders}`, batch.flat());
  }
}
