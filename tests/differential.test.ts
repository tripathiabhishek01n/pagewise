// Copyright (c) 2026 Abhishek Tripathi. MIT License.
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { Database } from '../src/engine/index.ts';
import type { Value } from '../src/engine/index.ts';
import { Random } from '../src/sample/random.ts';

/**
 * Runs random statements against this engine and against SQLite and requires the
 * same answers. Generated SQL stays inside the part of the language where the two
 * agree by design: SQLite types values at run time and we type expressions ahead
 * of time, so INTEGER and REAL are never mixed inside COALESCE or CASE, and reals
 * are never turned into text.
 */
type Kind = 'INTEGER' | 'REAL' | 'TEXT';
interface Column {
  name: string;
  type: Kind;
}

const TABLES: Record<string, Column[]> = {
  a: [
    { name: 'id', type: 'INTEGER' },
    { name: 'n', type: 'INTEGER' },
    { name: 'r', type: 'REAL' },
    { name: 's', type: 'TEXT' },
  ],
  b: [
    { name: 'id', type: 'INTEGER' },
    { name: 'a_id', type: 'INTEGER' },
    { name: 'n', type: 'INTEGER' },
    { name: 's', type: 'TEXT' },
  ],
  c: [
    { name: 'k', type: 'TEXT' },
    { name: 'b_id', type: 'INTEGER' },
    { name: 'r', type: 'REAL' },
  ],
};
const WORDS = ['', 'a', 'A', 'ab', 'aB', 'abc', 'b', 'Ba', 'x_y', '50%', 'é', '😀', '\uffee', "it's"];
const PATTERNS = ['%', 'a%', '%b', '%B%', '_', '_b%', 'x__', '%\uffee', 'é', '__', ''];
const INDEXES = [
  'CREATE INDEX a_n ON a (n)',
  'CREATE INDEX a_s_n ON a (s, n)',
  'CREATE INDEX a_r ON a (r)',
  'CREATE INDEX b_a ON b (a_id)',
  'CREATE INDEX b_n_s ON b (n, s)',
  'CREATE INDEX c_b ON c (b_id, k)',
  'CREATE INDEX c_k ON c (k)',
];

const quote = (v: Value): string => (v === null ? 'NULL' : typeof v === 'string' ? `'${v.replaceAll("'", "''")}'` : String(v));

class Generator {
  readonly r: Random;
  scope: Array<{ alias: string; columns: Column[] }> = [];

  constructor(r: Random) {
    this.r = r;
  }

  literal(type: Kind): string {
    const { r } = this;
    if (r.chance(0.06)) return 'NULL';
    if (type === 'INTEGER') return String(r.int(-3, 12));
    if (type === 'REAL') return `${r.int(-8, 24) / 4}`.replace(/^(-?\d+)$/, '$1.0');
    return quote(r.pick(WORDS));
  }

  column(type: Kind): string | null {
    const options = this.scope.flatMap((t) => t.columns.filter((c) => c.type === type).map((c) => `${t.alias}.${c.name}`));
    return options.length ? this.r.pick(options) : null;
  }

  value(type: Kind, depth = 2): string {
    const { r } = this;
    if (depth === 0 || r.chance(0.55)) return (r.chance(0.75) ? this.column(type) : null) ?? this.literal(type);
    const again = (t: Kind = type): string => this.value(t, depth - 1);
    if (type === 'TEXT') {
      return r.pick([
        () => `(${again()} || ${again()})`,
        () => `UPPER(${again()})`,
        () => `LOWER(${again()})`,
        () => `SUBSTR(${again()}, ${r.int(-3, 3)}, ${r.int(-2, 3)})`,
        () => `COALESCE(${again()}, ${again()})`,
        () => `(${again('INTEGER')} || ${again()})`,
        () => `CASE WHEN ${this.condition(depth - 1)} THEN ${again()} ELSE ${again()} END`,
        () => `CAST(${again('INTEGER')} AS TEXT)`,
        () => `TRIM(${again()})`,
      ])();
    }
    return r.pick([
      () => `(${again()} + ${again()})`,
      () => `(${again()} - ${again()})`,
      () => `(${again()} * ${again()})`,
      () => `(${again()} / ${again()})`,
      () => (type === 'INTEGER' ? `(${again()} % ${again()})` : `ABS(${again()})`),
      () => `(- ${again()})`,
      () => `COALESCE(${again()}, ${again()})`,
      () => `NULLIF(${again()}, ${again()})`,
      () => `CASE WHEN ${this.condition(depth - 1)} THEN ${again()} END`,
      () => (type === 'INTEGER' ? `LENGTH(${again('TEXT')})` : `(${again()} * ${again('INTEGER')})`),
      () => (type === 'INTEGER' ? `CAST(${again('REAL')} AS INTEGER)` : `CAST(${again('INTEGER')} AS REAL)`),
    ])();
  }

  condition(depth = 2): string {
    const { r } = this;
    if (depth > 0 && r.chance(0.45)) {
      const again = (): string => this.condition(depth - 1);
      return r.pick([() => `(${again()} AND ${again()})`, () => `(${again()} OR ${again()})`, () => `(NOT ${again()})`])();
    }
    const type = r.pick<Kind>(['INTEGER', 'INTEGER', 'REAL', 'TEXT']);
    const left = (r.chance(0.7) ? this.column(type) : null) ?? this.value(type, 1);
    const not = r.chance(0.3) ? 'NOT ' : '';
    return r.pick([
      () => `${left} ${r.pick(['=', '=', '<>', '<', '<=', '>', '>='])} ${this.value(type === 'REAL' && r.chance(0.3) ? 'INTEGER' : type, 1)}`,
      () => `${this.literal(type)} ${r.pick(['=', '<', '>='])} ${left}`,
      () => `${left} IS ${not}NULL`,
      () => `${left} ${not}BETWEEN ${this.literal(type)} AND ${this.literal(type)}`,
      () => `${left} ${not}IN (${Array.from({ length: r.int(1, 4) }, () => (r.chance(0.8) ? this.literal(type) : this.value(type, 1))).join(', ')})`,
      () => `${this.value('TEXT', 1)} ${not}LIKE ${quote(r.pick(PATTERNS))}`,
    ])();
  }

  from(): string {
    const { r } = this;
    this.scope = [];
    let text = '';
    const count = r.pick([1, 1, 2, 2, 3, 4]);
    for (let i = 0; i < count; i++) {
      const table = r.pick(Object.keys(TABLES));
      const alias = `t${i}`;
      const before = [...this.scope];
      this.scope.push({ alias, columns: TABLES[table] });
      if (i === 0) {
        text = `${table} ${alias}`;
        continue;
      }
      // Mostly equality joins on related columns, as real queries have, with some arbitrary conditions mixed in.
      const ints = (cols: Column[]): string[] => cols.filter((c) => c.type === 'INTEGER').map((c) => c.name);
      const other = r.pick(before);
      const equality = `${other.alias}.${r.pick(ints(other.columns))} = ${alias}.${r.pick(ints(TABLES[table]))}`;
      const on = r.chance(0.6) ? equality : r.chance(0.7) ? `${equality} AND ${this.condition(1)}` : this.condition(1);
      const small = count > 2 && !on.startsWith(equality);
      text += ` ${r.pick(['JOIN', 'JOIN', 'LEFT JOIN'])} ${table} ${alias} ON ${small ? `${equality} AND ${on}` : on}`;
    }
    return text;
  }

  select(): { sql: string; ordered: boolean } {
    const { r } = this;
    const from = this.from();
    const where = r.chance(0.7) ? ` WHERE ${this.condition()}` : '';
    const type = (): Kind => r.pick<Kind>(['INTEGER', 'REAL', 'TEXT']);
    let items: string[];
    let tail = '';
    if (r.chance(0.35)) {
      const groups = Array.from({ length: r.int(0, 2) }, () => (r.chance(0.7) ? (this.column(type()) ?? '') : this.value(type(), 1)))
        // A constant in GROUP BY can mean a column position, which is not what is being generated here.
        .filter((g) => /\bt\d\./.test(g));
      const aggregate = (): string => {
        const distinct = r.chance(0.2) ? 'DISTINCT ' : '';
        return r.pick([
          () => 'COUNT(*)',
          () => `COUNT(${distinct}${this.value(type(), 1)})`,
          () => `SUM(${distinct}${this.value(r.pick<Kind>(['INTEGER', 'REAL']), 1)})`,
          () => `AVG(${this.value(r.pick<Kind>(['INTEGER', 'REAL']), 1)})`,
          () => `${r.pick(['MIN', 'MAX'])}(${this.value(type(), 1)})`,
        ])();
      };
      items = [...groups, ...Array.from({ length: r.int(1, 3) }, aggregate)];
      if (groups.length) tail += ` GROUP BY ${groups.join(', ')}`;
      if (r.chance(0.4)) tail += ` HAVING ${r.pick([`COUNT(*) > ${r.int(0, 4)}`, `MAX(${this.value('INTEGER', 1)}) IS NOT NULL`, `SUM(${this.value('INTEGER', 0)}) >= 3 OR COUNT(*) = 1`])}`;
    } else {
      items = Array.from({ length: r.int(1, 4) }, () => this.value(type()));
    }
    const distinct = r.chance(0.2) ? 'DISTINCT ' : '';
    const ordered = r.chance(0.55);
    if (ordered) {
      tail += ` ORDER BY ${items.map((_, i) => `${i + 1}${r.pick(['', ' ASC', ' DESC'])}`).join(', ')}`;
      if (r.chance(0.5)) tail += ` LIMIT ${r.int(0, 15)}${r.chance(0.4) ? ` OFFSET ${r.int(0, 8)}` : ''}`;
    }
    return { sql: `SELECT ${distinct}${items.join(', ')} FROM ${from}${where}${tail}`, ordered };
  }

  /** ORDER BY on bare indexed columns with LIMIT, where an index may replace the sort. */
  indexOrder(): { sql: string; ordered: boolean } {
    const { r } = this;
    this.scope = [{ alias: 'a', columns: TABLES.a }];
    const desc = r.chance(0.5) ? ' DESC' : '';
    const where = r.chance(0.6) ? ` WHERE ${r.pick([`a.s = ${this.literal('TEXT')}`, `a.n > ${r.int(0, 9)}`, this.condition(1)])}` : '';
    const keys = r.pick([['id'], ['n', 'id'], ['s', 'n', 'id'], ['r', 'id']]);
    return { sql: `SELECT a.id, a.s, a.n FROM a${where} ORDER BY ${keys.map((k) => `a.${k}${desc}`).join(', ')} LIMIT ${r.int(1, 20)}`, ordered: true };
  }
}

const canonical = (row: Value[]): string => row.map((v) => (typeof v === 'number' ? `${Number(v.toPrecision(12)) || 0}` : JSON.stringify(v))).join('|');

function pair(seed: number, indexed: boolean): { r: Random; mine: Database; theirs: DatabaseSync; both: (sql: string) => void } {
  const r = new Random(seed);
  const mine = new Database({ poolPages: 16 });
  const theirs = new DatabaseSync(':memory:');
  const both = (sql: string): void => {
    mine.exec(sql);
    theirs.exec(sql);
  };
  both('CREATE TABLE a (id INTEGER PRIMARY KEY, n INTEGER, r REAL, s TEXT)');
  both('CREATE TABLE b (id INTEGER PRIMARY KEY, a_id INTEGER, n INTEGER, s TEXT)');
  both('CREATE TABLE c (k TEXT, b_id INTEGER, r REAL)');
  if (indexed) for (const sql of INDEXES) if (r.chance(0.7)) both(sql);
  const g = new Generator(r);
  const rows = (n: number, make: (i: number) => string): string => Array.from({ length: n }, (_, i) => `(${make(i + 1)})`).join(', ');
  both(`INSERT INTO a VALUES ${rows(60, (i) => `${i}, ${g.literal('INTEGER')}, ${g.literal('REAL')}, ${g.literal('TEXT')}`)}`);
  both(`INSERT INTO b VALUES ${rows(90, (i) => `${i}, ${r.chance(0.1) ? 'NULL' : r.int(1, 70)}, ${g.literal('INTEGER')}, ${g.literal('TEXT')}`)}`);
  both(`INSERT INTO c VALUES ${rows(70, () => `${g.literal('TEXT')}, ${r.chance(0.1) ? 'NULL' : r.int(1, 100)}, ${g.literal('REAL')}`)}`);
  if (indexed && r.chance(0.7)) mine.exec('ANALYZE');
  return { r, mine, theirs, both };
}

function compareSelect(mine: Database, theirs: DatabaseSync, sql: string, ordered: boolean): void {
  const expected = theirs.prepare(sql).all().map((row) => canonical(Object.values(row) as Value[]));
  // Duplicate column names collapse in SQLite's row objects, so generated queries number their columns.
  const actual = mine.exec(sql)[0].rows.map(canonical);
  if (!ordered) {
    expected.sort();
    actual.sort();
  }
  expect(actual, sql).toEqual(expected);
}

const named = (sql: string): string => {
  const at = sql.indexOf(' FROM ');
  const prefix = /^SELECT (DISTINCT )?/.exec(sql)![0];
  let depth = 0;
  let inString = false;
  let n = 0;
  let out = '';
  for (const c of sql.slice(prefix.length, at)) {
    if (c === "'") inString = !inString;
    if (!inString && c === '(') depth++;
    if (!inString && c === ')') depth--;
    out += c === ',' && depth === 0 && !inString ? ` AS o${n++},` : c;
  }
  return `${prefix}${out} AS o${n}${sql.slice(at)}`;
};

describe('SELECT agrees with SQLite', () => {
  it.each(Array.from({ length: 12 }, (_, i) => ({ seed: 100 + i, indexed: i % 3 !== 0 })))('100 random queries (seed $seed, indexes $indexed)', ({ seed, indexed }) => {
    const { r, mine, theirs } = pair(seed, indexed);
    const g = new Generator(r);
    for (let i = 0; i < 100; i++) {
      const { sql, ordered } = r.chance(0.12) ? g.indexOrder() : g.select();
      compareSelect(mine, theirs, named(sql), ordered);
    }
  });
});

describe('writes agree with SQLite', () => {
  it.each([201, 202, 203, 204])('120 random writes and rollbacks leave the same tables (seed %i)', (seed) => {
    const { r, mine, theirs } = pair(seed, true);
    const g = new Generator(r);
    const attempt = (sql: string): void => {
      const run = (f: () => void): boolean => {
        try {
          f();
          return true;
        } catch {
          return false;
        }
      };
      expect(run(() => mine.exec(sql)), sql).toBe(run(() => theirs.exec(sql)));
    };
    for (let i = 0; i < 120; i++) {
      const table = r.pick(['a', 'b', 'c']);
      g.scope = [{ alias: table, columns: TABLES[table] }];
      const column = r.pick(TABLES[table].slice(table === 'c' ? 0 : 1));
      attempt(
        r.pick([
          () => `UPDATE ${table} SET ${column.name} = ${g.value(column.type)} WHERE ${g.condition(1)}`,
          () => `UPDATE a SET id = ${r.int(1, 90)} WHERE id = ${r.int(1, 90)}`,
          () => `DELETE FROM ${table} WHERE ${g.condition(1)} AND ${g.condition(1)} AND ${g.condition(0)}`,
          () => `INSERT INTO a VALUES (${r.chance(0.5) ? 'NULL' : r.int(1, 120)}, ${g.literal('INTEGER')}, ${g.literal('REAL')}, ${g.literal('TEXT')})`,
          () => `INSERT INTO b (a_id, s) SELECT n, s FROM a WHERE ${r.pick(['n > 6', "s LIKE 'a%'"])} ORDER BY id LIMIT 5`,
          () => `INSERT INTO c VALUES (${g.literal('TEXT')}, ${r.int(1, 100)}, ${g.literal('REAL')}), (${g.literal('TEXT')}, NULL, NULL)`,
          () => r.pick(['BEGIN', 'COMMIT', 'ROLLBACK']),
        ])(),
      );
      if (i % 10 === 0) {
        for (const t of ['a', 'b', 'c']) compareSelect(mine, theirs, `SELECT ${TABLES[t].map((c) => c.name).join(', ')} FROM ${t}`, false);
        mine.verify();
      }
    }
  });
});
