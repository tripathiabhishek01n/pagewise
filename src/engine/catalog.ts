// Copyright (c) 2026 Abhishek Tripathi. MIT License.
import { SqlError, closest } from './errors.ts';
import type { Name } from './ast.ts';
import type { TableStats } from './stats.ts';
import { BTree } from './storage/btree.ts';
import { afterPrefix, decodeKey, encodeKey, trailingRowid } from './storage/keycodec.ts';
import { compareBytes, MAX_KEY } from './storage/page.ts';
import type { IoSink, Pager } from './storage/pager.ts';
import { RecordTree } from './storage/records.ts';
import { decodeRow, encodeRow } from './storage/rowcodec.ts';
import type { Row, SqlType, Value } from './values.ts';

export interface ColumnInfo {
  name: string;
  type: SqlType;
  notNull: boolean;
  defaultValue: Value;
}

interface TableDef {
  columns: ColumnInfo[];
  /** Position of the INTEGER PRIMARY KEY column, which is the row id itself; -1 if there is none. */
  rowidColumn: number;
}

interface IndexDef {
  columns: number[];
  unique: boolean;
  /** Created by a PRIMARY KEY or UNIQUE constraint, so it cannot be dropped on its own. */
  constraint: boolean;
}

export interface IndexInfo extends IndexDef {
  name: string;
  table: TableInfo;
  tree: BTree;
  sql: string;
}

/** The catalog is an ordinary tree at a fixed page, so it is transactional like any other data. */
export const CATALOG_ROOT = 1;

export class TableInfo {
  readonly name: string;
  readonly columns: ColumnInfo[];
  readonly rowidColumn: number;
  readonly records: RecordTree;
  readonly sql: string;
  readonly indexes: IndexInfo[] = [];
  stats: TableStats | null = null;
  #nextRowid: number | null = null;

  constructor(name: string, def: TableDef, records: RecordTree, sql: string) {
    this.name = name;
    this.columns = def.columns;
    this.rowidColumn = def.rowidColumn;
    this.records = records;
    this.sql = sql;
  }

  columnIndex(name: string): number {
    const wanted = name.toLowerCase();
    return this.columns.findIndex((c) => c.name.toLowerCase() === wanted);
  }

  indexKey(index: IndexInfo, row: readonly Value[], rowid: number): Uint8Array {
    const key = encodeKey([...index.columns.map((c) => row[c]), rowid]);
    if (key.length > MAX_KEY) throw new SqlError(`A value is too long for index ${index.name}; index keys are limited to ${MAX_KEY} bytes`);
    return key;
  }

  /** Decodes a stored row. The row id column lives in the key, not in the record. */
  read(key: Uint8Array, stored: Uint8Array, into: Row, base: number, needed?: readonly boolean[], sink?: IoSink): void {
    decodeRow(this.records.load(stored, sink), this.columns.length, into, base, needed);
    if (this.rowidColumn >= 0) into[base + this.rowidColumn] = trailingRowid(key);
  }

  fetch(rowid: number, into: Row, base: number, needed?: readonly boolean[], sink?: IoSink): boolean {
    const key = encodeKey([rowid]);
    const stored = this.records.tree.get(key, sink);
    if (!stored) return false;
    this.read(key, stored, into, base, needed, sink);
    return true;
  }

  insert(row: Row, sink?: IoSink): number {
    const explicit = this.rowidColumn >= 0 ? row[this.rowidColumn] : null;
    let rowid: number;
    if (typeof explicit === 'number') {
      rowid = explicit;
      if (this.records.tree.get(encodeKey([rowid]), sink)) this.#violation(this.rowidColumn >= 0 ? [this.rowidColumn] : [], [rowid]);
    } else {
      rowid = this.#next(sink);
      if (this.rowidColumn >= 0) row[this.rowidColumn] = rowid;
    }
    this.#checkNotNull(row);
    for (const index of this.indexes) this.#checkUnique(index, row, null, sink);
    this.records.put(encodeKey([rowid]), this.#encode(row), sink);
    for (const index of this.indexes) index.tree.put(this.indexKey(index, row, rowid), EMPTY, sink);
    if (this.#nextRowid !== null) this.#nextRowid = Math.max(this.#nextRowid, rowid + 1);
    return rowid;
  }

  update(rowid: number, before: Row, after: Row, sink?: IoSink): void {
    this.#checkNotNull(after);
    const target = this.rowidColumn >= 0 ? (after[this.rowidColumn] as number) : rowid;
    if (target !== rowid && this.records.tree.get(encodeKey([target]), sink)) this.#violation([this.rowidColumn], [target]);
    for (const index of this.indexes) this.#checkUnique(index, after, rowid, sink);
    for (const index of this.indexes) {
      const oldKey = this.indexKey(index, before, rowid);
      const newKey = this.indexKey(index, after, target);
      if (compareBytes(oldKey, newKey) === 0) continue;
      index.tree.delete(oldKey, sink);
      index.tree.put(newKey, EMPTY, sink);
    }
    if (target !== rowid) this.records.delete(encodeKey([rowid]), sink);
    this.records.put(encodeKey([target]), this.#encode(after), sink);
    this.#nextRowid = null;
  }

  delete(rowid: number, row: Row, sink?: IoSink): void {
    for (const index of this.indexes) index.tree.delete(this.indexKey(index, row, rowid), sink);
    this.records.delete(encodeKey([rowid]), sink);
    this.#nextRowid = null;
  }

  #encode(row: Row): Uint8Array {
    return encodeRow(this.rowidColumn >= 0 ? row.map((v, i) => (i === this.rowidColumn ? null : v)) : row);
  }

  #next(sink?: IoSink): number {
    if (this.#nextRowid === null) {
      const last = this.records.tree.lastKey(sink);
      this.#nextRowid = last ? Math.max(1, trailingRowid(last) + 1) : 1;
    }
    if (!Number.isSafeInteger(this.#nextRowid)) throw new SqlError(`Table ${this.name} has run out of row ids`);
    return this.#nextRowid;
  }

  #checkNotNull(row: Row): void {
    this.columns.forEach((c, i) => {
      if (c.notNull && row[i] === null) throw new SqlError(`${this.name}.${c.name} cannot be NULL`);
    });
  }

  /** NULLs never conflict with each other, so a key containing one is always unique. */
  #checkUnique(index: IndexInfo, row: Row, self: number | null, sink?: IoSink): void {
    if (!index.unique) return;
    const values = index.columns.map((c) => row[c]);
    if (values.includes(null)) return;
    const prefix = encodeKey(values);
    const cursor = index.tree.scan(prefix, afterPrefix(prefix), false, sink);
    while (cursor.next()) if (trailingRowid(cursor.key) !== self) this.#violation(index.columns, values);
  }

  #violation(columns: number[], values: Value[]): never {
    const names = columns.map((c) => `${this.name}.${this.columns[c].name}`).join(', ');
    const shown = values.map((v) => (typeof v === 'string' ? `'${v}'` : String(v))).join(', ');
    throw new SqlError(`Duplicate value ${shown} for unique ${names}`);
  }
}

const EMPTY = new Uint8Array(0);

/** Table and index definitions, loaded from and stored in the catalog tree. */
export class Catalog {
  readonly tables = new Map<string, TableInfo>();
  readonly indexes = new Map<string, IndexInfo>();
  readonly #pager: Pager;
  readonly #tree: RecordTree;

  constructor(pager: Pager) {
    this.#pager = pager;
    this.#tree = new RecordTree(pager, new BTree(pager, CATALOG_ROOT));
    const entries: Row[] = [];
    const cursor = this.#tree.scan(null, null);
    while (cursor.next()) {
      const row: Row = [];
      decodeRow(this.#tree.load(cursor.value), 5, row, 0);
      entries.push([...decodeKey(cursor.key), ...row]);
    }
    const parsed = <T>(json: Value): T => JSON.parse(String(json)) as T;
    for (const [kind, key, name, root, , sql, def] of entries) {
      if (kind !== 'table') continue;
      const records = new RecordTree(pager, new BTree(pager, Number(root)));
      this.tables.set(String(key), new TableInfo(String(name), parsed<TableDef>(def), records, String(sql)));
    }
    for (const [kind, key, name, root, owner, sql, def] of entries) {
      const table = this.tables.get(String(owner));
      if (!table) continue;
      if (kind === 'index') {
        const index: IndexInfo = { ...parsed<IndexDef>(def), name: String(name), table, tree: new BTree(pager, Number(root)), sql: String(sql) };
        this.indexes.set(String(key), index);
        table.indexes.push(index);
      } else if (kind === 'stats') {
        table.stats = parsed<TableStats>(def);
      }
    }
  }

  static format(pager: Pager): void {
    const tree = BTree.create(pager);
    if (tree.root !== CATALOG_ROOT) throw new Error('The catalog must be the first tree in a new database.');
  }

  table(name: Name, sql: string): TableInfo {
    const table = this.tables.get(name.name.toLowerCase());
    if (table) return table;
    const guess = closest(name.name, [...this.tables.values()].map((t) => t.name));
    throw new SqlError(`There is no table named "${name.name}"${guess ? `; did you mean ${guess}?` : ''}`, sql, name);
  }

  createTable(name: string, def: TableDef, sql: string): TableInfo {
    const records = new RecordTree(this.#pager, BTree.create(this.#pager));
    const table = new TableInfo(name, def, records, sql);
    this.tables.set(name.toLowerCase(), table);
    this.#save('table', name, records.tree.root, null, sql, def);
    return table;
  }

  createIndex(name: string, table: TableInfo, def: IndexDef, sql: string, sink?: IoSink): IndexInfo {
    const index: IndexInfo = { ...def, name, table, tree: BTree.create(this.#pager), sql };
    this.#fill(index, sink);
    this.indexes.set(name.toLowerCase(), index);
    table.indexes.push(index);
    this.#save('index', name, index.tree.root, table.name.toLowerCase(), sql, def);
    return index;
  }

  /** Sorting the keys first means they arrive in order, which packs the leaves full. */
  #fill(index: IndexInfo, sink?: IoSink): void {
    const { table } = index;
    const needed = table.columns.map((_, i) => index.columns.includes(i));
    const keys: Uint8Array[] = [];
    const cursor = table.records.scan(null, null, false, sink);
    const row: Row = [];
    while (cursor.next()) {
      table.read(cursor.key, cursor.value, row, 0, needed, sink);
      keys.push(table.indexKey(index, row, trailingRowid(cursor.key)));
    }
    keys.sort(compareBytes);
    let previous: Value[] | null = null;
    for (const key of keys) {
      if (index.unique) {
        const values = decodeKey(key).slice(0, -1);
        if (previous && !values.includes(null) && compareBytes(encodeKey(previous), encodeKey(values)) === 0) {
          throw new SqlError(`Cannot create unique index ${index.name}: the value ${values.join(', ')} appears more than once`);
        }
        previous = values;
      }
      index.tree.put(key, EMPTY, sink);
    }
  }

  dropIndex(index: IndexInfo): void {
    index.tree.destroy();
    this.indexes.delete(index.name.toLowerCase());
    index.table.indexes.splice(index.table.indexes.indexOf(index), 1);
    this.#tree.delete(encodeKey(['index', index.name.toLowerCase()]));
  }

  dropTable(table: TableInfo): void {
    for (const index of [...table.indexes]) this.dropIndex(index);
    table.records.destroy();
    this.tables.delete(table.name.toLowerCase());
    this.#tree.delete(encodeKey(['stats', table.name.toLowerCase()]));
    this.#tree.delete(encodeKey(['table', table.name.toLowerCase()]));
  }

  saveStats(table: TableInfo, stats: TableStats): void {
    table.stats = stats;
    this.#save('stats', table.name, 0, table.name.toLowerCase(), '', stats);
  }

  #save(kind: string, name: string, root: number, owner: string | null, sql: string, def: object): void {
    this.#tree.put(encodeKey([kind, name.toLowerCase()]), encodeRow([name, root, owner, sql, JSON.stringify(def)]));
  }

  /** Checks every tree and that no page is lost or claimed twice. Throws on the first problem. */
  verify(): void {
    const owner = new Map<number, string>([[0, 'the header']]);
    const claim = (id: number, who: string): void => {
      const other = owner.get(id);
      if (other) throw new Error(`Page ${id} belongs to both ${other} and ${who}`);
      owner.set(id, who);
    };
    const checkRecords = (records: RecordTree, who: string): void => {
      records.tree.verify();
      for (const id of records.tree.pages()) claim(id, who);
      const cursor = records.scan(null, null);
      while (cursor.next()) for (const id of records.chain(cursor.value)) claim(id, who);
    };
    checkRecords(this.#tree, 'the catalog');
    for (const table of this.tables.values()) {
      checkRecords(table.records, table.name);
      for (const index of table.indexes) {
        index.tree.verify();
        for (const id of index.tree.pages()) claim(id, index.name);
        if (index.tree.info().entries !== table.records.tree.info().entries) {
          throw new Error(`Index ${index.name} and table ${table.name} disagree on the number of rows`);
        }
        const row: Row = [];
        const cursor = index.tree.scan(null, null);
        while (cursor.next()) {
          const rowid = trailingRowid(cursor.key);
          if (!table.fetch(rowid, row, 0) || compareBytes(table.indexKey(index, row, rowid), cursor.key) !== 0) {
            throw new Error(`Index ${index.name} does not match row ${rowid} of ${table.name}`);
          }
        }
      }
    }
    for (const id of this.#pager.freePages()) claim(id, 'the free list');
    for (let id = 0; id < this.#pager.pageCount; id++) if (!owner.has(id)) throw new Error(`Page ${id} is not used by anything`);
  }
}
