// Copyright (c) 2026 Abhishek Tripathi. MIT License.
import type {
  BinaryOp,
  ColumnDef,
  Expr,
  Name,
  OrderItem,
  ParsedStatement,
  Select,
  SelectItem,
  Statement,
  TableRef,
} from './ast.ts';
import { SqlError, closest } from './errors.ts';
import type { Span } from './errors.ts';
import { RESERVED, scan } from './lexer.ts';
import type { Token } from './lexer.ts';
import type { SqlType } from './values.ts';

/** Binding powers, loosest first. NOT sits between AND and the comparisons, as in standard SQL. */
const POWER = { or: 1, and: 2, not: 3, equality: 4, order: 5, sum: 6, product: 7, concat: 8, unary: 9 };

const BINARY: Record<string, { op: BinaryOp; power: number }> = {
  OR: { op: 'OR', power: POWER.or },
  AND: { op: 'AND', power: POWER.and },
  '=': { op: '=', power: POWER.equality },
  '==': { op: '=', power: POWER.equality },
  '<>': { op: '<>', power: POWER.equality },
  '!=': { op: '<>', power: POWER.equality },
  '<': { op: '<', power: POWER.order },
  '<=': { op: '<=', power: POWER.order },
  '>': { op: '>', power: POWER.order },
  '>=': { op: '>=', power: POWER.order },
  '+': { op: '+', power: POWER.sum },
  '-': { op: '-', power: POWER.sum },
  '*': { op: '*', power: POWER.product },
  '/': { op: '/', power: POWER.product },
  '%': { op: '%', power: POWER.product },
  '||': { op: '||', power: POWER.concat },
};

const TYPES: Record<string, SqlType> = { INTEGER: 'INTEGER', INT: 'INTEGER', REAL: 'REAL', TEXT: 'TEXT' };
const STATEMENTS = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'CREATE', 'DROP', 'EXPLAIN', 'ANALYZE', 'BEGIN', 'COMMIT', 'ROLLBACK'];
const MAX_DEPTH = 200;

/** Parses a script of one or more statements separated by semicolons. */
export function parse(sql: string): ParsedStatement[] {
  return new Parser(sql).script();
}

class Parser {
  readonly #sql: string;
  readonly #tokens: Token[];
  #at = 0;
  #params = 0;
  #depth = 0;

  constructor(sql: string) {
    this.#sql = sql;
    this.#tokens = scan(sql).filter((t) => t.kind !== 'comment');
  }

  script(): ParsedStatement[] {
    const out: ParsedStatement[] = [];
    for (;;) {
      while (this.#take(';'));
      if (this.#peek().kind === 'eof') return out;
      this.#params = 0;
      const start = this.#peek().start;
      const statement = this.#statement();
      const end = this.#last().end;
      if (this.#peek().kind !== 'eof' && !this.#is(';')) this.#unexpected('the end of the statement');
      out.push({ statement, text: this.#sql.slice(start, end), span: { start, end } });
    }
  }

  // Token helpers. Bare words are matched by keyword, everything else by its symbol.

  #peek(ahead = 0): Token {
    return this.#tokens[Math.min(this.#at + ahead, this.#tokens.length - 1)];
  }

  #last(): Token {
    return this.#tokens[Math.max(0, this.#at - 1)];
  }

  #is(what: string, ahead = 0): boolean {
    const t = this.#peek(ahead);
    return t.kind === 'word' ? t.upper === what : t.kind === 'op' && t.text === what;
  }

  #take(what: string): boolean {
    if (!this.#is(what)) return false;
    this.#at++;
    return true;
  }

  #expect(what: string, context = ''): Token {
    if (!this.#is(what)) this.#unexpected(`${/^[A-Z]/.test(what) ? what : `"${what}"`}${context}`);
    this.#at++;
    return this.#last();
  }

  #unexpected(expected: string): never {
    const t = this.#peek();
    this.#rejectUnsupported(t);
    const found =
      t.kind === 'eof' ? 'the end of the input' : t.kind === 'string' ? `the string '${t.text}'` : `"${this.#sql.slice(t.start, t.end)}"`;
    // Point just past the last token when the input stops early, where the missing text belongs.
    const span = t.kind === 'eof' ? { start: this.#last().end, end: this.#last().end + 1 } : t;
    throw new SqlError(`Expected ${expected}, found ${found}`, this.#sql, span);
  }

  /** Names real SQL features that are deliberately missing instead of calling them syntax errors. */
  #rejectUnsupported(t: Token): void {
    const what: Record<string, string> = {
      UNION: 'UNION is not supported',
      INTERSECT: 'INTERSECT is not supported',
      EXCEPT: 'EXCEPT is not supported',
      WITH: 'WITH (common table expressions) is not supported',
      OVER: 'Window functions are not supported',
      RIGHT: 'RIGHT JOIN is not supported; swap the tables and use LEFT JOIN',
      FULL: 'FULL JOIN is not supported',
      NATURAL: 'NATURAL JOIN is not supported; write the ON condition',
      USING: 'USING is not supported; write the ON condition',
      SELECT: 'Subqueries are not supported',
      EXISTS: 'Subqueries are not supported',
      REFERENCES: 'Foreign keys are not supported',
      FOREIGN: 'Foreign keys are not supported',
      CHECK: 'CHECK constraints are not supported',
      RETURNING: 'RETURNING is not supported',
      ALTER: 'ALTER TABLE is not supported',
      COLLATE: 'COLLATE is not supported',
    };
    if (t.kind === 'word' && Object.hasOwn(what, t.upper)) throw new SqlError(what[t.upper], this.#sql, t);
  }

  #name(what: string): Name {
    const t = this.#peek();
    if (t.kind === 'quoted' || (t.kind === 'word' && !RESERVED.has(t.upper))) {
      this.#at++;
      return { name: t.text, start: t.start, end: t.end };
    }
    if (t.kind === 'word') {
      this.#rejectUnsupported(t);
      throw new SqlError(`Expected ${what}, found the keyword ${t.upper}; quote it as "${t.text}" to use it as a name`, this.#sql, t);
    }
    return this.#unexpected(what);
  }

  #list<T>(item: () => T): T[] {
    const out = [item()];
    while (this.#take(',')) out.push(item());
    return out;
  }

  // Statements

  #statement(): Statement {
    const t = this.#peek();
    if (this.#is('SELECT')) return this.#select();
    if (this.#take('INSERT')) return this.#insert();
    if (this.#take('UPDATE')) return this.#update();
    if (this.#take('DELETE')) {
      this.#expect('FROM');
      const table = this.#name('a table name');
      return { k: 'delete', table, where: this.#take('WHERE') ? this.#expr() : null };
    }
    if (this.#take('CREATE')) return this.#create();
    if (this.#take('DROP')) {
      const what = this.#take('TABLE') ? 'table' : this.#take('INDEX') ? 'index' : this.#unexpected('TABLE or INDEX');
      const ifExists = this.#take('IF');
      if (ifExists) this.#expect('EXISTS');
      return { k: 'drop', what, name: this.#name(`the ${what} name`), ifExists };
    }
    if (this.#take('EXPLAIN')) {
      const analyze = this.#take('ANALYZE');
      const inner = this.#peek();
      const statement = this.#statement();
      if (!['select', 'insert', 'update', 'delete'].includes(statement.k)) {
        throw new SqlError('EXPLAIN works on SELECT, INSERT, UPDATE and DELETE', this.#sql, inner);
      }
      return { k: 'explain', analyze, statement };
    }
    if (this.#take('ANALYZE')) {
      const named = this.#peek().kind !== 'eof' && !this.#is(';');
      return { k: 'analyze', table: named ? this.#name('a table name') : null };
    }
    if (this.#take('BEGIN')) {
      this.#take('TRANSACTION');
      return { k: 'begin' };
    }
    if (this.#take('COMMIT')) {
      this.#take('TRANSACTION');
      return { k: 'commit' };
    }
    if (this.#take('ROLLBACK')) {
      this.#take('TRANSACTION');
      return { k: 'rollback' };
    }
    if (t.kind === 'word') {
      this.#rejectUnsupported(t);
      const guess = closest(t.text, STATEMENTS);
      throw new SqlError(`"${t.text}" does not start a statement${guess ? `; did you mean ${guess}?` : ''}`, this.#sql, t);
    }
    return this.#unexpected('a statement');
  }

  #create(): Statement {
    const unique = this.#take('UNIQUE');
    if (!unique && this.#take('TABLE')) return this.#createTable();
    if (!this.#take('INDEX')) this.#unexpected(unique ? 'INDEX' : 'TABLE, INDEX or UNIQUE INDEX');
    const ifNotExists = this.#ifNotExists();
    const name = this.#name('the index name');
    this.#expect('ON');
    const table = this.#name('a table name');
    this.#expect('(');
    const columns = this.#list(() => {
      const column = this.#name('a column name');
      if (this.#is('DESC')) throw new SqlError('Descending index columns are not supported; indexes can be read in both directions', this.#sql, this.#peek());
      this.#take('ASC');
      return column;
    });
    this.#expect(')', ' to close the column list');
    return { k: 'createIndex', name, ifNotExists, unique, table, columns };
  }

  #ifNotExists(): boolean {
    if (!this.#take('IF')) return false;
    this.#expect('NOT');
    this.#expect('EXISTS');
    return true;
  }

  #createTable(): Statement {
    const ifNotExists = this.#ifNotExists();
    const name = this.#name('the table name');
    this.#expect('(');
    const columns: ColumnDef[] = [];
    const keys: Array<{ primary: boolean; columns: Name[] }> = [];
    do {
      const primary = this.#is('PRIMARY');
      if (primary || this.#is('UNIQUE')) {
        this.#at++;
        if (primary) this.#expect('KEY');
        this.#expect('(');
        keys.push({ primary, columns: this.#list(() => this.#name('a column name')) });
        this.#expect(')');
      } else {
        this.#rejectUnsupported(this.#peek());
        columns.push(this.#columnDef());
      }
    } while (this.#take(','));
    this.#expect(')', ' or "," after the column');
    return { k: 'createTable', name, ifNotExists, columns, keys };
  }

  #columnDef(): ColumnDef {
    const name = this.#name('a column name');
    const t = this.#peek();
    if (t.kind !== 'word' || !Object.hasOwn(TYPES, t.upper)) {
      const found = t.kind === 'word' && !RESERVED.has(t.upper) ? `"${t.text}" is not a column type` : `Column "${name.name}" needs a type`;
      throw new SqlError(`${found}; use INTEGER, REAL or TEXT`, this.#sql, t.kind === 'eof' ? name : t);
    }
    this.#at++;
    const column: ColumnDef = { name, type: TYPES[t.upper], primaryKey: false, unique: false, notNull: false, defaultValue: null };
    for (;;) {
      if (this.#take('PRIMARY')) {
        this.#expect('KEY');
        column.primaryKey = true;
      } else if (this.#take('UNIQUE')) column.unique = true;
      else if (this.#take('NOT')) {
        this.#expect('NULL');
        column.notNull = true;
      } else if (this.#take('NULL')) column.notNull = false;
      else if (this.#take('DEFAULT')) column.defaultValue = this.#expr(POWER.unary);
      else return column;
    }
  }

  #insert(): Statement {
    this.#expect('INTO');
    const table = this.#name('a table name');
    let columns: Name[] | null = null;
    if (this.#take('(')) {
      columns = this.#list(() => this.#name('a column name'));
      this.#expect(')', ' to close the column list');
    }
    if (this.#is('SELECT')) return { k: 'insert', table, columns, source: this.#select() };
    if (!this.#take('VALUES')) this.#unexpected(columns ? 'VALUES or SELECT' : 'a column list, VALUES or SELECT');
    const rows = this.#list(() => {
      this.#expect('(', ' to start a row of values');
      const row = this.#list(() => this.#expr());
      this.#expect(')', ' or "," in the row of values');
      return row;
    });
    return { k: 'insert', table, columns, source: { k: 'values', rows } };
  }

  #update(): Statement {
    const table = this.#name('a table name');
    this.#expect('SET');
    const sets = this.#list(() => {
      const column = this.#name('a column name');
      this.#expect('=');
      return { column, value: this.#expr() };
    });
    return { k: 'update', table, sets, where: this.#take('WHERE') ? this.#expr() : null };
  }

  #select(): Select {
    const start = this.#expect('SELECT').start;
    const distinct = this.#take('DISTINCT');
    if (!distinct) this.#take('ALL');
    const items = this.#list(() => this.#selectItem());
    const from = this.#take('FROM') ? this.#from() : [];
    const where = this.#take('WHERE') ? this.#expr() : null;
    let groupBy: Expr[] = [];
    if (this.#take('GROUP')) {
      this.#expect('BY');
      groupBy = this.#list(() => this.#expr());
    }
    const having = this.#take('HAVING') ? this.#expr() : null;
    let orderBy: OrderItem[] = [];
    if (this.#take('ORDER')) {
      this.#expect('BY');
      orderBy = this.#list(() => {
        const e = this.#expr();
        const desc = this.#take('DESC');
        if (!desc) this.#take('ASC');
        return { e, desc };
      });
    }
    let limit: Expr | null = null;
    let offset: Expr | null = null;
    if (this.#take('LIMIT')) {
      limit = this.#expr();
      if (this.#take('OFFSET')) offset = this.#expr();
    }
    this.#rejectUnsupported(this.#peek());
    return { k: 'select', distinct, items, from, where, groupBy, having, orderBy, limit, offset, span: { start, end: this.#last().end } };
  }

  #selectItem(): SelectItem {
    const t = this.#peek();
    if (this.#take('*')) return { k: 'star', table: null, span: t };
    if ((t.kind === 'word' || t.kind === 'quoted') && this.#is('.', 1) && this.#is('*', 2)) {
      this.#at += 3;
      return { k: 'star', table: t.text, span: { start: t.start, end: this.#last().end } };
    }
    if (this.#is('FROM')) this.#unexpected('a column or expression');
    const e = this.#expr();
    const text = this.#sql.slice(e.span.start, e.span.end);
    return { k: 'expr', e, alias: this.#alias()?.name ?? null, text };
  }

  #alias(): Name | null {
    if (this.#take('AS')) return this.#name('an alias');
    const t = this.#peek();
    return t.kind === 'quoted' || (t.kind === 'word' && !RESERVED.has(t.upper)) ? this.#name('an alias') : null;
  }

  #from(): TableRef[] {
    const out = [this.#tableRef('inner')];
    for (;;) {
      if (this.#take(',')) {
        out.push(this.#tableRef('inner'));
      } else if (this.#take('CROSS')) {
        this.#expect('JOIN');
        out.push(this.#tableRef('inner'));
      } else if (this.#is('JOIN') || this.#is('INNER') || this.#is('LEFT')) {
        const left = this.#take('LEFT');
        if (left) this.#take('OUTER');
        else this.#take('INNER');
        this.#expect('JOIN');
        const ref = this.#tableRef(left ? 'left' : 'inner');
        this.#expect('ON', ' with the join condition');
        ref.on = this.#expr();
        out.push(ref);
      } else {
        return out;
      }
    }
  }

  #tableRef(join: 'inner' | 'left'): TableRef {
    if (this.#is('(')) throw new SqlError('Subqueries and nested joins are not supported in FROM', this.#sql, this.#peek());
    const table = this.#name('a table name');
    return { table, alias: this.#alias() ?? table, join, on: null };
  }

  // Expressions: a Pratt parser. Each loop turn extends `left` while the next operator binds tighter than `min`.

  #expr(min = 0): Expr {
    if (++this.#depth > MAX_DEPTH) throw new SqlError('This expression is nested too deeply', this.#sql, this.#peek());
    let left = this.#prefix();
    for (;;) {
      const t = this.#peek();
      const symbol = t.kind === 'word' ? t.upper : t.kind === 'op' ? t.text : '';
      const binary = Object.hasOwn(BINARY, symbol) ? BINARY[symbol] : undefined;
      if (binary) {
        if (binary.power <= min) break;
        this.#at++;
        const r = this.#expr(binary.power);
        left = { k: 'binary', op: binary.op, l: left, r, span: join(left.span, r.span) };
        continue;
      }
      if (POWER.equality <= min) break;
      const next = this.#predicate(left);
      if (!next) break;
      left = next;
    }
    this.#depth--;
    return left;
  }

  /** IS NULL, BETWEEN, IN and LIKE, which follow their operand and share the precedence of "=". */
  #predicate(left: Expr): Expr | null {
    if (this.#take('IS')) {
      const not = this.#take('NOT');
      if (!this.#take('NULL')) this.#unexpected(not ? 'NULL' : 'NULL or NOT NULL');
      return { k: 'isnull', e: left, not, span: join(left.span, this.#last()) };
    }
    const not = this.#is('NOT') && ['BETWEEN', 'IN', 'LIKE'].includes(this.#peek(1).upper);
    if (not) this.#at++;
    if (this.#take('BETWEEN')) {
      const low = this.#expr(POWER.equality);
      this.#expect('AND', ' in BETWEEN');
      const high = this.#expr(POWER.equality);
      return { k: 'between', e: left, low, high, not, span: join(left.span, high.span) };
    }
    if (this.#take('LIKE')) {
      const pattern = this.#expr(POWER.equality);
      return { k: 'like', e: left, pattern, not, span: join(left.span, pattern.span) };
    }
    if (this.#take('IN')) {
      this.#expect('(', ' after IN');
      if (this.#is('SELECT')) this.#rejectUnsupported(this.#peek());
      const list = this.#list(() => this.#expr());
      this.#expect(')', ' to close the IN list');
      return { k: 'in', e: left, list, not, span: join(left.span, this.#last()) };
    }
    return null;
  }

  #prefix(): Expr {
    const t = this.#peek();
    const span: Span = { start: t.start, end: t.end };
    if (t.kind === 'number') {
      this.#at++;
      const value = Number(t.text);
      const integer = /^\d+$/.test(t.text);
      if (integer && !Number.isSafeInteger(value)) throw new SqlError('This integer is outside the supported range of ±2^53', this.#sql, t);
      if (!Number.isFinite(value)) throw new SqlError('This number is too large', this.#sql, t);
      return { k: 'literal', value, type: integer ? 'INTEGER' : 'REAL', span };
    }
    if (t.kind === 'string') {
      this.#at++;
      return { k: 'literal', value: t.text, type: 'TEXT', span };
    }
    if (t.kind === 'param') {
      this.#at++;
      return { k: 'param', index: this.#params++, span };
    }
    if (this.#take('(')) {
      if (this.#is('SELECT')) this.#rejectUnsupported(this.#peek());
      const e = this.#expr();
      this.#expect(')', ' to close the parenthesis');
      return { ...e, span: { start: t.start, end: this.#last().end } };
    }
    if (this.#is('-') || this.#is('+')) {
      this.#at++;
      const e = this.#expr(POWER.unary);
      return { k: 'unary', op: t.text === '-' ? '-' : '+', e, span: join(span, e.span) };
    }
    if (this.#take('NOT')) {
      const e = this.#expr(POWER.not);
      return { k: 'unary', op: 'NOT', e, span: join(span, e.span) };
    }
    if (this.#take('NULL')) return { k: 'literal', value: null, type: 'NULL', span };
    if (this.#take('CASE')) return this.#case(t.start);
    if (this.#take('CAST')) {
      this.#expect('(');
      const e = this.#expr();
      this.#expect('AS');
      const type = this.#peek();
      if (!Object.hasOwn(TYPES, type.upper)) this.#unexpected('INTEGER, REAL or TEXT');
      this.#at++;
      this.#expect(')');
      return { k: 'cast', e, to: TYPES[type.upper], span: { start: t.start, end: this.#last().end } };
    }
    if (t.kind === 'word' && !this.#is('.', 1) && !this.#is('(', 1) && (t.upper === 'TRUE' || t.upper === 'FALSE')) {
      this.#at++;
      return { k: 'literal', value: t.upper === 'TRUE' ? 1 : 0, type: 'INTEGER', span };
    }
    if (t.kind === 'quoted' || (t.kind === 'word' && !RESERVED.has(t.upper))) {
      this.#at++;
      if (t.kind === 'word' && this.#is('(')) return this.#call(t);
      if (this.#take('.')) {
        const column = this.#name(`a column of "${t.text}"`);
        return { k: 'column', table: t.text, name: column.name, span: { start: t.start, end: column.end } };
      }
      return { k: 'column', table: null, name: t.text, span };
    }
    return this.#unexpected('an expression');
  }

  #call(name: Token): Expr {
    this.#expect('(');
    const star = this.#take('*');
    const distinct = !star && this.#take('DISTINCT');
    const args = star || this.#is(')') ? [] : this.#list(() => this.#expr());
    this.#expect(')', ' to close the function call');
    if (this.#is('OVER')) this.#rejectUnsupported(this.#peek());
    return { k: 'call', name: name.upper, args, star, distinct, span: { start: name.start, end: this.#last().end } };
  }

  #case(start: number): Expr {
    const operand = this.#is('WHEN') ? null : this.#expr();
    const whens: Array<{ when: Expr; then: Expr }> = [];
    while (this.#take('WHEN')) {
      const when = this.#expr();
      this.#expect('THEN');
      whens.push({ when, then: this.#expr() });
    }
    if (whens.length === 0) this.#unexpected('WHEN');
    const otherwise = this.#take('ELSE') ? this.#expr() : null;
    this.#expect('END', ' to close CASE');
    return { k: 'case', operand, whens, otherwise, span: { start, end: this.#last().end } };
  }
}

const join = (a: Span, b: Span): Span => ({ start: a.start, end: b.end });
