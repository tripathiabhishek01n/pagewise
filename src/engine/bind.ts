// Copyright (c) 2026 Abhishek Tripathi. MIT License.
import type { ArithmeticOp, CompareOp, Expr } from './ast.ts';
import type { TableInfo } from './catalog.ts';
import { SqlError, closest } from './errors.ts';
import type { Span } from './errors.ts';
import { FUNCTIONS } from './functions.ts';
import { formatValue } from './values.ts';
import type { ExprType, SqlType, Value } from './values.ts';

/**
 * Expressions after name resolution and type checking.
 *
 * Every table in FROM owns a fixed range of registers in one shared array, so a
 * column is just a register number and operators pass rows along by writing
 * registers. Types are fully known here, which is how 7 / 2 (integers) and
 * 7.0 / 2 (reals) can differ although both are JavaScript numbers at run time.
 */
export type Bound = { type: ExprType; span: Span } & (
  | { k: 'literal'; value: Value }
  | { k: 'reg'; reg: number; name: string; /** Position in FROM, or -1 for a computed register. */ table: number; column: number }
  | { k: 'agg'; fn: AggregateName; arg: Bound | null; distinct: boolean }
  | { k: 'neg'; e: Bound }
  | { k: 'not'; e: Bound }
  | { k: 'and' | 'or'; l: Bound; r: Bound }
  | { k: 'compare'; op: CompareOp; l: Bound; r: Bound }
  | { k: 'math'; op: ArithmeticOp; l: Bound; r: Bound }
  | { k: 'concat'; l: Bound; r: Bound }
  | { k: 'isnull'; e: Bound; not: boolean }
  | { k: 'in'; e: Bound; list: Bound[]; not: boolean }
  | { k: 'like'; e: Bound; pattern: Bound; not: boolean }
  | { k: 'case'; whens: Array<{ when: Bound; then: Bound }>; otherwise: Bound | null }
  | { k: 'cast'; e: Bound; to: SqlType }
  | { k: 'call'; name: string; args: Bound[] }
);

export type AggregateName = 'COUNT' | 'SUM' | 'AVG' | 'MIN' | 'MAX';
const AGGREGATES = new Set<string>(['COUNT', 'SUM', 'AVG', 'MIN', 'MAX']);

export interface ScopeTable {
  table: TableInfo;
  alias: string;
  /** First register of this table's columns. */
  base: number;
}

export class Scope {
  readonly tables: ScopeTable[] = [];
  readonly sql: string;
  readonly params: readonly Value[];
  registers = 0;

  constructor(sql: string, params: readonly Value[]) {
    this.sql = sql;
    this.params = params;
  }

  add(table: TableInfo, alias: string, span: Span): ScopeTable {
    if (this.tables.some((t) => t.alias.toLowerCase() === alias.toLowerCase())) {
      throw new SqlError(`"${alias}" is used twice in FROM; give one of them an alias`, this.sql, span);
    }
    const entry = { table, alias, base: this.registers };
    this.registers += table.columns.length;
    this.tables.push(entry);
    return entry;
  }

  column(t: number, c: number, span: Span): Bound {
    const { table, alias, base } = this.tables[t];
    const name = this.tables.length > 1 ? `${alias}.${table.columns[c].name}` : table.columns[c].name;
    return { k: 'reg', reg: base + c, name, table: t, column: c, type: table.columns[c].type, span };
  }

  fail(message: string, span: Span): never {
    throw new SqlError(message, this.sql, span);
  }

  /** Resolves a column name, or returns null if no table has it. */
  resolve(e: Extract<Expr, { k: 'column' }>): Bound | null {
    if (e.table !== null) {
      const wanted = e.table.toLowerCase();
      const t = this.tables.findIndex((x) => x.alias.toLowerCase() === wanted);
      if (t < 0) {
        const guess = closest(e.table, this.tables.map((x) => x.alias));
        this.fail(`"${e.table}" is not a table in this query${guess ? `; did you mean ${guess}?` : ''}`, e.span);
      }
      const { table } = this.tables[t];
      const c = table.columnIndex(e.name);
      if (c >= 0) return this.column(t, c, e.span);
      const guess = closest(e.name, table.columns.map((x) => x.name));
      this.fail(`Table ${table.name} has no column "${e.name}"${guess ? `; did you mean ${guess}?` : ''}`, e.span);
    }
    const matches = this.tables.flatMap((x, t) => {
      const c = x.table.columnIndex(e.name);
      return c < 0 ? [] : [{ t, c }];
    });
    if (matches.length > 1) {
      const options = matches.map((m) => `${this.tables[m.t].alias}.${e.name}`).join(' or ');
      this.fail(`"${e.name}" is ambiguous; write ${options}`, e.span);
    }
    return matches.length ? this.column(matches[0].t, matches[0].c, e.span) : null;
  }

  unknownColumn(e: Extract<Expr, { k: 'column' }>, extra: string[] = []): never {
    const guess = closest(e.name, [...this.tables.flatMap((t) => t.table.columns.map((c) => c.name)), ...extra]);
    this.fail(`There is no column named "${e.name}"${guess ? `; did you mean ${guess}?` : ''}`, e.span);
  }
}

export interface BindOptions {
  /** What to call the clause in "aggregates are not allowed in ..."; null where they are allowed. */
  noAggregates: string | null;
  /** Output aliases that may be referenced here. */
  aliases?: ReadonlyMap<string, Bound>;
}

export function bind(e: Expr, scope: Scope, options: BindOptions): Bound {
  const go = (x: Expr): Bound => bind(x, scope, options);
  const { span } = e;

  switch (e.k) {
    case 'literal':
      return { k: 'literal', value: e.value, type: e.type, span };

    case 'param': {
      if (e.index >= scope.params.length) scope.fail(`No value was given for parameter ${e.index + 1}`, span);
      const value = scope.params[e.index];
      if (typeof value === 'number' && !Number.isFinite(value)) scope.fail(`Parameter ${e.index + 1} is not a finite number`, span);
      const type = value === null ? 'NULL' : typeof value === 'string' ? 'TEXT' : Number.isSafeInteger(value) ? 'INTEGER' : 'REAL';
      return { k: 'literal', value, type, span };
    }

    case 'column': {
      const found = scope.resolve(e);
      if (found) return found;
      const alias = options.aliases?.get(e.name.toLowerCase());
      return alias ? { ...alias, span } : scope.unknownColumn(e, [...(options.aliases?.keys() ?? [])]);
    }

    case 'unary': {
      const inner = go(e.e);
      if (e.op === 'NOT') return { k: 'not', e: condition(inner, scope), type: 'INTEGER', span };
      numeric(inner, `"${e.op}"`, scope);
      if (e.op === '+') return inner;
      if (inner.k === 'literal' && typeof inner.value === 'number') return { ...inner, value: -inner.value, span };
      return { k: 'neg', e: inner, type: inner.type, span };
    }

    case 'binary': {
      const l = go(e.l);
      const r = go(e.r);
      if (e.op === 'AND' || e.op === 'OR') {
        return { k: e.op === 'AND' ? 'and' : 'or', l: condition(l, scope), r: condition(r, scope), type: 'INTEGER', span };
      }
      if (e.op === '||') return { k: 'concat', l, r, type: 'TEXT', span };
      if (e.op === '+' || e.op === '-' || e.op === '*' || e.op === '/' || e.op === '%') {
        numeric(l, `"${e.op}"`, scope);
        numeric(r, `"${e.op}"`, scope);
        if (e.op === '%') for (const x of [l, r]) if (x.type === 'REAL') scope.fail('"%" needs INTEGER operands; use CAST', x.span);
        return { k: 'math', op: e.op, l, r, type: l.type === 'REAL' || r.type === 'REAL' ? 'REAL' : 'INTEGER', span };
      }
      return compare(e.op, l, r, span, scope);
    }

    case 'isnull':
      return { k: 'isnull', e: go(e.e), not: e.not, type: 'INTEGER', span };

    case 'between': {
      // Rewritten as two comparisons so the planner can use either half as an index bound.
      const x = go(e.e);
      const range: Bound = {
        k: 'and',
        l: compare('>=', x, go(e.low), span, scope),
        r: compare('<=', x, go(e.high), span, scope),
        type: 'INTEGER',
        span,
      };
      return e.not ? { k: 'not', e: range, type: 'INTEGER', span } : range;
    }

    case 'in': {
      const x = go(e.e);
      const list = e.list.map(go);
      for (const item of list) comparable(x, item, scope);
      return { k: 'in', e: x, list, not: e.not, type: 'INTEGER', span };
    }

    case 'like': {
      const x = go(e.e);
      const pattern = go(e.pattern);
      for (const side of [x, pattern]) if (side.type !== 'TEXT' && side.type !== 'NULL') scope.fail(`LIKE needs TEXT, but this is ${side.type}`, side.span);
      return { k: 'like', e: x, pattern, not: e.not, type: 'INTEGER', span };
    }

    case 'case': {
      const operand = e.operand && go(e.operand);
      const whens = e.whens.map(({ when, then }) => {
        const w = go(when);
        return { when: operand ? compare('=', operand, w, when.span, scope) : condition(w, scope), then: go(then) };
      });
      const otherwise = e.otherwise && go(e.otherwise);
      const type = unify([...whens.map((w) => w.then), ...(otherwise ? [otherwise] : [])], 'CASE', scope);
      return { k: 'case', whens, otherwise, type, span };
    }

    case 'cast':
      return { k: 'cast', e: go(e.e), to: e.to, type: e.to, span };

    case 'call': {
      if (AGGREGATES.has(e.name)) return bindAggregate(e, scope, options);
      if (e.star || e.distinct) scope.fail(`${e.name} is not an aggregate function`, span);
      if (!Object.hasOwn(FUNCTIONS, e.name)) {
        const guess = closest(e.name, [...Object.keys(FUNCTIONS), ...AGGREGATES]);
        scope.fail(`There is no function named ${e.name}${guess ? `; did you mean ${guess}?` : ''}`, span);
      }
      const fn = FUNCTIONS[e.name];
      const args = e.args.map(go);
      if (args.length < fn.min || args.length > fn.max) {
        const wanted = fn.max === Infinity ? `at least ${fn.min}` : fn.min === fn.max ? `${fn.min}` : `${fn.min} or ${fn.max}`;
        scope.fail(`${e.name} takes ${wanted} argument${wanted === '1' ? '' : 's'}, not ${args.length}`, span);
      }
      fn.params.forEach((want, i) => {
        const arg = args[i];
        if (!arg || arg.type === 'NULL') return;
        if (want === 'number' ? arg.type === 'TEXT' : arg.type !== want) scope.fail(`${e.name} needs ${want === 'number' ? 'a number' : want} here, but this is ${arg.type}`, arg.span);
      });
      const type = fn.returns === 'unify' ? unify(args, e.name, scope) : fn.returns === 'first' ? args[0].type : fn.returns;
      return { k: 'call', name: e.name, args, type, span };
    }
  }
}

function bindAggregate(e: Extract<Expr, { k: 'call' }>, scope: Scope, options: BindOptions): Bound {
  const { span } = e;
  const fn = e.name as AggregateName;
  if (options.noAggregates) scope.fail(`${fn} is an aggregate and cannot be used in ${options.noAggregates}`, span);
  if (e.star && fn !== 'COUNT') scope.fail(`${fn}(*) is not valid; only COUNT accepts *`, span);
  if (!e.star && e.args.length !== 1) scope.fail(`${fn} takes 1 argument, not ${e.args.length}`, span);
  const arg = e.star ? null : bind(e.args[0], scope, { noAggregates: 'another aggregate' });
  if (arg && (fn === 'SUM' || fn === 'AVG')) numeric(arg, fn, scope);
  const type: ExprType = fn === 'COUNT' ? 'INTEGER' : fn === 'AVG' ? 'REAL' : (arg?.type ?? 'NULL');
  return { k: 'agg', fn, arg, distinct: e.distinct, type, span };
}

function compare(op: CompareOp, l: Bound, r: Bound, span: Span, scope: Scope): Bound {
  comparable(l, r, scope);
  return { k: 'compare', op, l, r, type: 'INTEGER', span };
}

function comparable(l: Bound, r: Bound, scope: Scope): void {
  if (l.type !== 'NULL' && r.type !== 'NULL' && (l.type === 'TEXT') !== (r.type === 'TEXT')) {
    scope.fail(`Cannot compare ${l.type} with ${r.type}`, { start: l.span.start, end: Math.max(l.span.end, r.span.end) });
  }
}

/** Checks that an expression can be used as a truth value. */
export function condition(e: Bound, scope: Scope): Bound {
  if (e.type === 'TEXT') scope.fail('This is TEXT, but a condition is needed here', e.span);
  return e;
}

function numeric(e: Bound, what: string, scope: Scope): void {
  if (e.type === 'TEXT') scope.fail(`${what} needs a number, but this is TEXT`, e.span);
}

function unify(items: Bound[], what: string, scope: Scope): ExprType {
  let type: ExprType = 'NULL';
  for (const item of items) {
    if (item.type === 'NULL' || item.type === type) continue;
    if (type === 'NULL') type = item.type;
    else if (item.type === 'TEXT' || type === 'TEXT') scope.fail(`${what} mixes ${type} with ${item.type}`, item.span);
    else type = 'REAL';
  }
  return type;
}

/** Direct sub-expressions. */
export function children(e: Bound): Bound[] {
  switch (e.k) {
    case 'literal':
    case 'reg':
      return [];
    case 'agg':
      return e.arg ? [e.arg] : [];
    case 'neg':
    case 'not':
    case 'isnull':
    case 'cast':
      return [e.e];
    case 'and':
    case 'or':
    case 'compare':
    case 'math':
    case 'concat':
      return [e.l, e.r];
    case 'in':
      return [e.e, ...e.list];
    case 'like':
      return [e.e, e.pattern];
    case 'case':
      return [...e.whens.flatMap((w) => [w.when, w.then]), ...(e.otherwise ? [e.otherwise] : [])];
    case 'call':
      return e.args;
  }
}

/** Rebuilds an expression, letting `f` replace any node. Returning null from `f` descends into it. */
export function rewrite(e: Bound, f: (e: Bound) => Bound | null): Bound {
  const replaced = f(e);
  if (replaced) return replaced;
  const go = (x: Bound): Bound => rewrite(x, f);
  switch (e.k) {
    case 'literal':
    case 'reg':
      return e;
    case 'agg':
      return { ...e, arg: e.arg && go(e.arg) };
    case 'neg':
    case 'not':
    case 'isnull':
    case 'cast':
      return { ...e, e: go(e.e) };
    case 'and':
    case 'or':
    case 'compare':
    case 'math':
    case 'concat':
      return { ...e, l: go(e.l), r: go(e.r) };
    case 'in':
      return { ...e, e: go(e.e), list: e.list.map(go) };
    case 'like':
      return { ...e, e: go(e.e), pattern: go(e.pattern) };
    case 'case':
      return { ...e, whens: e.whens.map((w) => ({ when: go(w.when), then: go(w.then) })), otherwise: e.otherwise && go(e.otherwise) };
    case 'call':
      return { ...e, args: e.args.map(go) };
  }
}

export function contains(e: Bound, test: (e: Bound) => boolean): boolean {
  return test(e) || children(e).some((c) => contains(c, test));
}

/** Bit set of the FROM tables an expression reads. */
export function tablesOf(e: Bound): number {
  if (e.k === 'reg') return e.table < 0 ? 0 : 1 << e.table;
  return children(e).reduce((mask, c) => mask | tablesOf(c), 0);
}

/** Two expressions with equal signatures compute the same thing. */
export function signature(e: Bound): string {
  return JSON.stringify(e, (key, value: unknown) => (key === 'span' ? undefined : value));
}

export function conjuncts(e: Bound | null): Bound[] {
  if (!e) return [];
  return e.k === 'and' ? [...conjuncts(e.l), ...conjuncts(e.r)] : [e];
}

const LEVEL: Record<string, number> = { or: 1, and: 2, not: 3, compare: 4, isnull: 4, in: 4, like: 4, math: 6, concat: 8 };

/** SQL-like text of a bound expression, for plan descriptions. */
export function show(e: Bound, min = 0): string {
  const level = LEVEL[e.k] ?? 10;
  const text = render(e, level);
  return level < min ? `(${text})` : text;
}

function render(e: Bound, level: number): string {
  switch (e.k) {
    case 'literal':
      return typeof e.value === 'string' ? `'${e.value.replaceAll("'", "''")}'` : formatValue(e.value, e.type);
    case 'reg':
      return e.name;
    case 'agg':
      return `${e.fn}(${e.distinct ? 'DISTINCT ' : ''}${e.arg ? show(e.arg) : '*'})`;
    case 'neg':
      return `-${show(e.e, 10)}`;
    case 'not':
      return `NOT ${show(e.e, 4)}`;
    case 'and':
      return `${show(e.l, level)} AND ${show(e.r, level)}`;
    case 'or':
      return `${show(e.l, level)} OR ${show(e.r, level)}`;
    case 'compare':
    case 'math':
      return `${show(e.l, level)} ${e.op} ${show(e.r, level + 1)}`;
    case 'concat':
      return `${show(e.l, level)} || ${show(e.r, level + 1)}`;
    case 'isnull':
      return `${show(e.e, level)} IS ${e.not ? 'NOT ' : ''}NULL`;
    case 'in':
      return `${show(e.e, level)} ${e.not ? 'NOT ' : ''}IN (${e.list.map((x) => show(x)).join(', ')})`;
    case 'like':
      return `${show(e.e, level)} ${e.not ? 'NOT ' : ''}LIKE ${show(e.pattern, level + 1)}`;
    case 'case':
      return `CASE ${e.whens.map((w) => `WHEN ${show(w.when)} THEN ${show(w.then)}`).join(' ')}${e.otherwise ? ` ELSE ${show(e.otherwise)}` : ''} END`;
    case 'cast':
      return `CAST(${show(e.e)} AS ${e.to})`;
    case 'call':
      return `${e.name}(${e.args.map((x) => show(x)).join(', ')})`;
  }
}
