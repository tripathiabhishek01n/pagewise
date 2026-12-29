// Copyright (c) 2026 Abhishek Tripathi. MIT License.
import type { Span } from './errors.ts';
import type { ExprType, SqlType, Value } from './values.ts';

export type CompareOp = '=' | '<>' | '<' | '<=' | '>' | '>=';
export type ArithmeticOp = '+' | '-' | '*' | '/' | '%';
export type BinaryOp = 'AND' | 'OR' | CompareOp | ArithmeticOp | '||';

export type Expr = { span: Span } & (
  | { k: 'literal'; value: Value; type: ExprType }
  | { k: 'param'; index: number }
  | { k: 'column'; table: string | null; name: string }
  | { k: 'unary'; op: '-' | '+' | 'NOT'; e: Expr }
  | { k: 'binary'; op: BinaryOp; l: Expr; r: Expr }
  | { k: 'isnull'; e: Expr; not: boolean }
  | { k: 'between'; e: Expr; low: Expr; high: Expr; not: boolean }
  | { k: 'in'; e: Expr; list: Expr[]; not: boolean }
  | { k: 'like'; e: Expr; pattern: Expr; not: boolean }
  | { k: 'case'; operand: Expr | null; whens: Array<{ when: Expr; then: Expr }>; otherwise: Expr | null }
  | { k: 'cast'; e: Expr; to: SqlType }
  | { k: 'call'; name: string; args: Expr[]; star: boolean; distinct: boolean }
);

export interface Name extends Span {
  name: string;
}

export interface TableRef {
  table: Name;
  alias: Name;
  /** How this table joins everything before it. The first table is always 'inner'. */
  join: 'inner' | 'left';
  on: Expr | null;
}

export type SelectItem =
  | { k: 'star'; table: string | null; span: Span }
  | { k: 'expr'; e: Expr; alias: string | null; text: string };

export interface OrderItem {
  e: Expr;
  desc: boolean;
}

export interface Select {
  k: 'select';
  distinct: boolean;
  items: SelectItem[];
  from: TableRef[];
  where: Expr | null;
  groupBy: Expr[];
  having: Expr | null;
  orderBy: OrderItem[];
  limit: Expr | null;
  offset: Expr | null;
  span: Span;
}

export interface ColumnDef {
  name: Name;
  type: SqlType;
  primaryKey: boolean;
  unique: boolean;
  notNull: boolean;
  defaultValue: Expr | null;
}

export type Statement =
  | Select
  | {
      k: 'createTable';
      name: Name;
      ifNotExists: boolean;
      columns: ColumnDef[];
      /** Table-level PRIMARY KEY (...) and UNIQUE (...) constraints. */
      keys: Array<{ primary: boolean; columns: Name[] }>;
    }
  | { k: 'createIndex'; name: Name; ifNotExists: boolean; unique: boolean; table: Name; columns: Name[] }
  | { k: 'drop'; what: 'table' | 'index'; name: Name; ifExists: boolean }
  | { k: 'insert'; table: Name; columns: Name[] | null; source: { k: 'values'; rows: Expr[][] } | Select }
  | { k: 'update'; table: Name; sets: Array<{ column: Name; value: Expr }>; where: Expr | null }
  | { k: 'delete'; table: Name; where: Expr | null }
  | { k: 'explain'; analyze: boolean; statement: Statement }
  | { k: 'analyze'; table: Name | null }
  | { k: 'begin' }
  | { k: 'commit' }
  | { k: 'rollback' };

export interface ParsedStatement {
  statement: Statement;
  /** The statement's own text, without the trailing semicolon. */
  text: string;
  span: Span;
}
