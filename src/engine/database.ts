// Copyright (c) 2026 Abhishek Tripathi. MIT License.
import type { Expr, ParsedStatement, Select, Statement } from './ast.ts';
import { bind, condition, Scope } from './bind.ts';
import type { Bound } from './bind.ts';
import { Catalog } from './catalog.ts';
import type { ColumnInfo, TableInfo } from './catalog.ts';
import { compile } from './compile.ts';
import { SqlError } from './errors.ts';
import { build } from './exec.ts';
import type { Actual } from './exec.ts';
import { describe, planText } from './explain.ts';
import type { PlanReport } from './explain.ts';
import { parse } from './parser.ts';
import type { Plan } from './plan.ts';
import { isConstant } from './selectivity.ts';
import { planSelect, planTarget } from './select.ts';
import type { OutputColumn } from './select.ts';
import { analyzeTable } from './stats.ts';
import type { BTree, TreeInfo } from './storage/btree.ts';
import { MemoryFile } from './storage/file.ts';
import type { BlockFile } from './storage/file.ts';
import { decodeKey } from './storage/keycodec.ts';
import { CAPACITY, cellCount, cellKey, child, isLeaf, level, usedBytes } from './storage/page.ts';
import { IoSink, Pager } from './storage/pager.ts';
import { PageStore } from './storage/wal.ts';
import type { RecoveryReport } from './storage/wal.ts';
import type { ExprType, Row, Value } from './values.ts';

export interface DatabaseOptions {
  /** Main file and write-ahead log. Omit for a database that lives in memory. */
  files?: { db: BlockFile; wal: BlockFile };
  /** Buffer pool size in 4 KB pages. */
  poolPages?: number;
  /** Log length, in pages, at which it is folded back into the main file. */
  checkpointFrames?: number;
}

export interface QueryResult {
  kind: Statement['k'];
  sql: string;
  columns: OutputColumn[];
  rows: Row[];
  /** Rows inserted, updated or deleted. */
  changes: number;
  /** One-line summary for statements that return no rows. */
  message: string;
  plan: PlanReport | null;
  io: { fetches: number; hits: number; misses: number };
  planMs: number;
  runMs: number;
}

export interface TreeNode {
  id: number;
  level: number;
  keys: number;
  /** Share of the page's capacity in use, 0 to 1. */
  fill: number;
  first: Value[];
  last: Value[];
  children: number[];
}

export interface TreeSnapshot extends TreeInfo {
  name: string;
  kind: 'table' | 'index';
  table: string;
  keyColumns: string[];
  nodes: TreeNode[];
}

export interface SchemaTable {
  name: string;
  rows: number;
  pages: number;
  sql: string;
  analyzed: boolean;
  columns: Array<{ name: string; type: string; notNull: boolean; primaryKey: boolean }>;
  indexes: Array<{ name: string; columns: string[]; unique: boolean; constraint: boolean; pages: number }>;
}

interface Outcome {
  columns?: OutputColumn[];
  rows?: Row[];
  changes?: number;
  message?: string;
  plan?: PlanReport;
  planMs?: number;
}

const TEXT_TYPE: ExprType = 'TEXT';

/** One connection to one database. Statements run one at a time, start to finish. */
export class Database {
  readonly #store: PageStore;
  readonly #pager: Pager;
  #catalog: Catalog;
  #inTransaction = false;
  #closed = false;

  constructor(options: DatabaseOptions = {}) {
    const files = options.files ?? { db: new MemoryFile(), wal: new MemoryFile() };
    this.#store = new PageStore(files.db, files.wal);
    this.#pager = new Pager(this.#store, options.poolPages ?? 512, options.checkpointFrames ?? 1000);
    if (this.#pager.initialise()) {
      Catalog.format(this.#pager);
      this.#pager.commit();
    }
    this.#catalog = new Catalog(this.#pager);
  }

  get inTransaction(): boolean {
    return this.#inTransaction;
  }

  get recovery(): RecoveryReport {
    return this.#store.recovery;
  }

  get storage(): { pages: number; walFrames: number; cachedPages: number; poolPages: number } {
    return {
      pages: this.#pager.pageCount,
      walFrames: this.#store.walFrames,
      cachedPages: this.#pager.cached,
      poolPages: this.#pager.capacity,
    };
  }

  /** Runs a script and returns one result per statement. Stops at the first error, which it throws. */
  exec(sql: string, params: readonly Value[] = []): QueryResult[] {
    const statements = parse(sql);
    if (params.length > 0 && statements.length > 1) throw new SqlError('Parameters can only be used with a single statement');
    return statements.map((s) => this.run(s, sql, params));
  }

  /** Runs one SELECT and returns its rows as objects. */
  query(sql: string, params: readonly Value[] = []): Array<Record<string, Value>> {
    const results = this.exec(sql, params);
    const last = results.at(-1);
    if (!last) return [];
    return last.rows.map((row) => Object.fromEntries(last.columns.map((c, i) => [c.name, row[i]])));
  }

  /** Runs one parsed statement. `sql` must be the text it was parsed from, for error positions. */
  run(parsed: ParsedStatement, sql: string, params: readonly Value[] = []): QueryResult {
    if (this.#closed) throw new Error('This database is closed.');
    const { statement } = parsed;
    const before = { hits: this.#pager.hits, misses: this.#pager.misses };
    const started = performance.now();
    const outcome = this.#atomically(statement, () => this.#dispatch(statement, parsed.text, sql, params));
    const elapsed = performance.now() - started;
    const hits = this.#pager.hits - before.hits;
    const misses = this.#pager.misses - before.misses;
    const planMs = outcome.planMs ?? 0;
    return {
      kind: statement.k,
      sql: parsed.text,
      columns: outcome.columns ?? [],
      rows: outcome.rows ?? [],
      changes: outcome.changes ?? 0,
      message: outcome.message ?? '',
      plan: outcome.plan ?? null,
      io: { fetches: hits + misses, hits, misses },
      planMs,
      runMs: elapsed - planMs,
    };
  }

  /** Folds the log into the main file. */
  checkpoint(): void {
    if (this.#inTransaction) throw new SqlError('Cannot checkpoint inside a transaction');
    this.#store.checkpoint();
  }

  /** Discards any open transaction, folds the log into the main file and closes both files. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#pager.rollback();
    try {
      this.#store.checkpoint();
    } finally {
      this.#store.close();
    }
  }

  schema(): SchemaTable[] {
    return [...this.#catalog.tables.values()].map((t) => {
      const info = t.records.tree.info();
      return {
        name: t.name,
        rows: info.entries,
        pages: info.leafPages,
        sql: t.sql,
        analyzed: t.stats !== null,
        columns: t.columns.map((c, i) => ({ name: c.name, type: c.type, notNull: c.notNull, primaryKey: i === t.rowidColumn })),
        indexes: t.indexes.map((i) => ({
          name: i.name,
          columns: i.columns.map((c) => t.columns[c].name),
          unique: i.unique,
          constraint: i.constraint,
          pages: i.tree.info().leafPages,
        })),
      };
    });
  }

  /** The page structure of a table or index, read without disturbing the counters. */
  tree(name: string): TreeSnapshot | null {
    const key = name.toLowerCase();
    const table = this.#catalog.tables.get(key);
    if (table) {
      const pk = table.rowidColumn >= 0 ? table.columns[table.rowidColumn].name : 'row id';
      return { name: table.name, kind: 'table', table: table.name, keyColumns: [pk], ...this.#snapshot(table.records.tree) };
    }
    const index = this.#catalog.indexes.get(key);
    if (!index) return null;
    const keyColumns = [...index.columns.map((c) => index.table.columns[c].name), 'row id'];
    return { name: index.name, kind: 'index', table: index.table.name, keyColumns, ...this.#snapshot(index.tree) };
  }

  /** Checks every page, tree and index entry. Throws on the first inconsistency. */
  verify(): void {
    this.#catalog.verify();
  }

  #snapshot(tree: BTree): TreeInfo & { nodes: TreeNode[] } {
    const nodes = tree.pages().map((id): TreeNode => {
      const d = this.#pager.peek(id);
      const n = cellCount(d);
      return {
        id,
        level: level(d),
        keys: n,
        fill: usedBytes(d) / CAPACITY,
        first: n ? decodeKey(cellKey(d, 0)) : [],
        last: n ? decodeKey(cellKey(d, n - 1)) : [],
        children: isLeaf(d) ? [] : Array.from({ length: n + 1 }, (_, i) => child(d, i - 1)),
      };
    });
    return { ...tree.info(), nodes };
  }

  /**
   * Outside a transaction a statement commits on its own. Inside one, a failing
   * statement undoes only its own changes and the transaction stays open.
   */
  #atomically(statement: Statement, work: () => Outcome): Outcome {
    if (statement.k === 'begin' || statement.k === 'commit' || statement.k === 'rollback') return work();
    if (this.#inTransaction) this.#pager.beginStatement();
    try {
      const outcome = work();
      if (this.#inTransaction) this.#pager.endStatement();
      else this.#pager.commit();
      return outcome;
    } catch (error) {
      if (this.#inTransaction) this.#pager.rollbackStatement();
      else this.#pager.rollback();
      this.#catalog = new Catalog(this.#pager);
      throw error;
    }
  }

  #dispatch(s: Statement, text: string, sql: string, params: readonly Value[]): Outcome {
    switch (s.k) {
      case 'select':
        return this.#select(s, sql, params, true);
      case 'insert':
        return this.#insert(s, sql, params, true);
      case 'update':
      case 'delete':
        return this.#modify(s, sql, params, true);
      case 'explain':
        return this.#explain(s, sql, params);
      case 'createTable':
        return this.#createTable(s, text, sql);
      case 'createIndex':
        return this.#createIndex(s, text, sql);
      case 'drop':
        return this.#drop(s, sql);
      case 'analyze': {
        const tables = s.table ? [this.#catalog.table(s.table, sql)] : [...this.#catalog.tables.values()];
        for (const t of tables) this.#catalog.saveStats(t, analyzeTable(t));
        return { message: `Analyzed ${tables.length} table${tables.length === 1 ? '' : 's'}` };
      }
      case 'begin':
        if (this.#inTransaction) throw new SqlError('A transaction is already open');
        this.#inTransaction = true;
        return { message: 'Transaction started' };
      case 'commit':
        if (!this.#inTransaction) throw new SqlError('There is no open transaction to commit');
        this.#pager.commit();
        this.#inTransaction = false;
        return { message: 'Committed' };
      case 'rollback':
        if (!this.#inTransaction) throw new SqlError('There is no open transaction to roll back');
        this.#pager.rollback();
        this.#inTransaction = false;
        this.#catalog = new Catalog(this.#pager);
        return { message: 'Rolled back' };
    }
  }

  #select(s: Select, sql: string, params: readonly Value[], execute: boolean): Outcome {
    const started = performance.now();
    const { plan, columns, outputs, registers } = planSelect(s, this.#catalog, sql, params);
    const planMs = performance.now() - started;
    if (!execute) return { columns, plan: describe(plan, null), planMs };
    const actuals = new Map<Plan, Actual>();
    const regs: Row = new Array<Value>(registers).fill(null);
    const root = build(plan, regs, actuals);
    const rows: Row[] = [];
    root.open();
    while (root.next()) rows.push(outputs.map((r) => regs[r]));
    return { columns, rows, plan: describe(plan, actuals), planMs };
  }

  #explain(s: Extract<Statement, { k: 'explain' }>, sql: string, params: readonly Value[]): Outcome {
    const inner = s.statement;
    let outcome: Outcome;
    if (inner.k === 'select') outcome = this.#select(inner, sql, params, s.analyze);
    else if (inner.k === 'insert') outcome = this.#insert(inner, sql, params, s.analyze);
    else if (inner.k === 'update' || inner.k === 'delete') outcome = this.#modify(inner, sql, params, s.analyze);
    else throw new SqlError('EXPLAIN works on SELECT, INSERT, UPDATE and DELETE');
    const lines = outcome.plan ? planText(outcome.plan) : [];
    return { ...outcome, columns: [{ name: 'plan', type: TEXT_TYPE }], rows: lines.map((l) => [l]) };
  }

  #insert(s: Extract<Statement, { k: 'insert' }>, sql: string, params: readonly Value[], execute: boolean): Outcome {
    const table = this.#catalog.table(s.table, sql);
    const targets = s.columns
      ? s.columns.map((name) => {
          const c = table.columnIndex(name.name);
          if (c < 0) new Scope(sql, params).fail(`Table ${table.name} has no column "${name.name}"`, name);
          return c;
        })
      : table.columns.map((_, i) => i);
    s.columns?.forEach((name, i) => {
      if (targets.indexOf(targets[i]) !== i) new Scope(sql, params).fail(`Column "${name.name}" is listed twice`, name);
    });
    const scope = new Scope(sql, params);
    const io = new IoSink();
    const place = (values: Row): Row => {
      const row = table.columns.map((c) => c.defaultValue);
      targets.forEach((c, i) => (row[c] = values[i]));
      return row;
    };
    const countMismatch = (got: number): string => `${table.name} needs ${targets.length} value${targets.length === 1 ? '' : 's'} here, but got ${got}`;

    let rows: Row[];
    let source: PlanReport | null = null;
    if (s.source.k === 'values') {
      rows = s.source.rows.map((values) => {
        if (values.length !== targets.length) scope.fail(countMismatch(values.length), { start: values[0].span.start, end: values[values.length - 1].span.end });
        return place(values.map((e, i) => compile(this.#assignable(bind(e, scope, { noAggregates: 'VALUES' }), table.columns[targets[i]], scope))([])));
      });
    } else {
      const select = s.source;
      const outcome = this.#select(select, sql, params, execute);
      const columns = outcome.columns ?? [];
      if (columns.length !== targets.length) scope.fail(countMismatch(columns.length), select.span);
      columns.forEach((c, i) => {
        const probe: Bound = { k: 'literal', value: null, type: c.type, span: select.span };
        this.#assignable(probe, table.columns[targets[i]], scope);
      });
      rows = (outcome.rows ?? []).map(place);
      source = outcome.plan ?? null;
    }
    if (execute) for (const row of rows) table.insert(row, io);
    const plan = writeReport('Insert', table, io, rows.length, execute, source);
    return { changes: execute ? rows.length : 0, message: `Inserted ${plural(rows.length)}`, plan };
  }

  #modify(s: Extract<Statement, { k: 'update' | 'delete' }>, sql: string, params: readonly Value[], execute: boolean): Outcome {
    const started = performance.now();
    const table = this.#catalog.table(s.table, sql);
    const scope = new Scope(sql, params);
    const { base } = scope.add(table, table.name, s.table);
    const where = s.where && condition(bind(s.where, scope, { noAggregates: 'WHERE' }), scope);
    const sets = (s.k === 'update' ? s.sets : []).map(({ column, value }) => {
      const c = table.columnIndex(column.name);
      if (c < 0) scope.fail(`Table ${table.name} has no column "${column.name}"`, column);
      return { c, f: compile(this.#assignable(bind(value, scope, { noAggregates: 'SET' }), table.columns[c], scope)) };
    });
    const { plan, rowidReg } = planTarget(table, scope, where);
    const planMs = performance.now() - started;
    const verb = s.k === 'update' ? 'Update' : 'Delete';
    const io = new IoSink();
    if (!execute) return { plan: writeReport(verb, table, io, plan.est.rows, false, describe(plan, null)), planMs };

    // All targets are found before anything changes, so a moved row can never be visited twice.
    const actuals = new Map<Plan, Actual>();
    const regs: Row = new Array<Value>(scope.registers).fill(null);
    const root = build(plan, regs, actuals);
    const found: Array<{ rowid: number; before: Row; after: Row }> = [];
    root.open();
    while (root.next()) {
      const before = regs.slice(base, base + table.columns.length);
      const after = before.slice();
      for (const { c, f } of sets) after[c] = f(regs);
      found.push({ rowid: regs[rowidReg] as number, before, after });
    }
    for (const { rowid, before, after } of found) {
      if (s.k === 'update') {
        if (table.rowidColumn >= 0 && after[table.rowidColumn] === null) throw new SqlError(`${table.name}.${table.columns[table.rowidColumn].name} cannot be NULL`);
        table.update(rowid, before, after, io);
      } else {
        table.delete(rowid, before, io);
      }
    }
    const report = writeReport(verb, table, io, plan.est.rows, true, describe(plan, actuals), found.length);
    return { changes: found.length, message: `${verb}d ${plural(found.length)}`, plan: report, planMs };
  }

  /** Columns are strictly typed: only NULL and INTEGER-to-REAL convert on their own. */
  #assignable(e: Bound, column: ColumnInfo, scope: Scope): Bound {
    if (e.type === 'NULL' || e.type === column.type || (e.type === 'INTEGER' && column.type === 'REAL')) return e;
    const hint = e.type === 'REAL' && column.type === 'INTEGER' ? '; use CAST or ROUND to choose how to convert' : '';
    return scope.fail(`Column ${column.name} is ${column.type}, but this is ${e.type}${hint}`, e.span);
  }

  #createTable(s: Extract<Statement, { k: 'createTable' }>, text: string, sql: string): Outcome {
    const scope = new Scope(sql, []);
    if (this.#catalog.tables.has(s.name.name.toLowerCase())) {
      if (s.ifNotExists) return { message: `Table ${s.name.name} already exists` };
      scope.fail(`Table "${s.name.name}" already exists`, s.name);
    }
    this.#nameIsFree(s.name, scope);
    const find = (name: { name: string; start: number; end: number }): number => {
      const c = s.columns.findIndex((x) => x.name.name.toLowerCase() === name.name.toLowerCase());
      return c >= 0 ? c : scope.fail(`There is no column named "${name.name}" in this table`, name);
    };
    s.columns.forEach((c, i) => {
      if (find(c.name) !== i) scope.fail(`Column "${c.name.name}" is defined twice`, c.name);
    });
    const keys = [
      ...s.columns.flatMap((c, i) => [...(c.primaryKey ? [{ primary: true, columns: [i], at: c.name }] : []), ...(c.unique ? [{ primary: false, columns: [i], at: c.name }] : [])]),
      ...s.keys.map((k) => ({ primary: k.primary, columns: k.columns.map(find), at: k.columns[0] })),
    ];
    const primary = keys.filter((k) => k.primary);
    if (primary.length > 1) scope.fail('A table can have only one primary key', primary[1].at);
    const inPrimary = new Set(primary.flatMap((k) => k.columns));
    // A single INTEGER primary key is the row id itself and needs no separate index.
    const rowidColumn = primary[0]?.columns.length === 1 && s.columns[primary[0].columns[0]].type === 'INTEGER' ? primary[0].columns[0] : -1;
    const columns = s.columns.map((c, i): ColumnInfo => {
      const info: ColumnInfo = { name: c.name.name, type: c.type, notNull: c.notNull || inPrimary.has(i), defaultValue: null };
      if (c.defaultValue) info.defaultValue = this.#constant(c.defaultValue, info, scope);
      return info;
    });
    const table = this.#catalog.createTable(s.name.name, { columns, rowidColumn }, text);
    const seen = new Set<string>();
    for (const k of keys) {
      const id = k.columns.join();
      if ((k.columns.length === 1 && k.columns[0] === rowidColumn) || seen.has(id)) continue;
      seen.add(id);
      const base = `${table.name}_${k.columns.map((c) => columns[c].name).join('_')}_key`;
      let name = base;
      for (let n = 2; this.#catalog.indexes.has(name.toLowerCase()) || this.#catalog.tables.has(name.toLowerCase()); n++) name = `${base}${n}`;
      this.#catalog.createIndex(name, table, { columns: k.columns, unique: true, constraint: true }, '');
    }
    return { message: `Created table ${table.name}` };
  }

  #constant(e: Expr, column: ColumnInfo, scope: Scope): Value {
    const bound = this.#assignable(bind(e, scope, { noAggregates: 'DEFAULT' }), column, scope);
    if (!isConstant(bound)) scope.fail('DEFAULT must be a constant', e.span);
    return compile(bound)([]);
  }

  #createIndex(s: Extract<Statement, { k: 'createIndex' }>, text: string, sql: string): Outcome {
    const scope = new Scope(sql, []);
    if (this.#catalog.indexes.has(s.name.name.toLowerCase())) {
      if (s.ifNotExists) return { message: `Index ${s.name.name} already exists` };
      scope.fail(`Index "${s.name.name}" already exists`, s.name);
    }
    this.#nameIsFree(s.name, scope);
    const table = this.#catalog.table(s.table, sql);
    const columns = s.columns.map((name) => {
      const c = table.columnIndex(name.name);
      return c >= 0 ? c : scope.fail(`Table ${table.name} has no column "${name.name}"`, name);
    });
    columns.forEach((c, i) => {
      if (columns.indexOf(c) !== i) scope.fail(`Column "${s.columns[i].name}" is listed twice`, s.columns[i]);
    });
    const index = this.#catalog.createIndex(s.name.name, table, { columns, unique: s.unique, constraint: false }, text);
    return { message: `Created index ${index.name} on ${table.name}` };
  }

  #nameIsFree(name: { name: string; start: number; end: number }, scope: Scope): void {
    const key = name.name.toLowerCase();
    if (this.#catalog.tables.has(key)) scope.fail(`There is already a table named "${name.name}"`, name);
    if (this.#catalog.indexes.has(key)) scope.fail(`There is already an index named "${name.name}"`, name);
  }

  #drop(s: Extract<Statement, { k: 'drop' }>, sql: string): Outcome {
    const scope = new Scope(sql, []);
    const key = s.name.name.toLowerCase();
    if (s.what === 'table') {
      if (!this.#catalog.tables.has(key) && s.ifExists) return { message: `There is no table ${s.name.name}` };
      const table = this.#catalog.table(s.name, sql);
      this.#catalog.dropTable(table);
      return { message: `Dropped table ${table.name}` };
    }
    const index = this.#catalog.indexes.get(key);
    if (!index) {
      if (s.ifExists) return { message: `There is no index ${s.name.name}` };
      return scope.fail(`There is no index named "${s.name.name}"`, s.name);
    }
    if (index.constraint) scope.fail(`Index ${index.name} belongs to a PRIMARY KEY or UNIQUE constraint and cannot be dropped`, s.name);
    this.#catalog.dropIndex(index);
    return { message: `Dropped index ${index.name}` };
  }
}

const plural = (n: number): string => `${n} row${n === 1 ? '' : 's'}`;

/** The plan node for the writing half of INSERT, UPDATE and DELETE. */
function writeReport(op: string, table: TableInfo, io: IoSink, rows: number, executed: boolean, source: PlanReport | null, actualRows = rows): PlanReport {
  const shift = (r: PlanReport): PlanReport => ({ ...r, id: r.id + 1, children: r.children.map(shift) });
  const depth = table.records.tree.info().height + table.indexes.reduce((n, i) => n + i.tree.info().height, 0);
  const details = table.indexes.length ? [{ label: 'Also updates', value: table.indexes.map((i) => i.name).join(', ') }] : [];
  return {
    id: 0,
    op,
    target: table.name,
    details,
    estimated: { rows, pages: rows * depth },
    actual: executed ? { rows: actualRows, pages: io.fetches, misses: io.misses, loops: 1 } : null,
    cost: (source?.cost ?? 0) + rows * depth,
    alternatives: [],
    touched: [...io.touched],
    children: source ? [shift(source)] : [],
  };
}
