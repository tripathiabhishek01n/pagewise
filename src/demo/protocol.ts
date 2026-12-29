// Copyright (c) 2026 Abhishek Tripathi. MIT License.
import type { QueryResult, SchemaTable, TreeSnapshot } from '../engine/index.ts';

export type StorageMode = 'browser' | 'memory';

export interface QueryView extends QueryResult {
  /** `rows` holds at most ROW_LIMIT rows; this is the full count. */
  totalRows: number;
  /** Structure of every tree the query read, as it was when the query ran. */
  trees: TreeSnapshot[];
}

export interface QueryError {
  message: string;
  excerpt: string | null;
  span: { start: number; end: number } | null;
}

export interface DatabaseState {
  storage: StorageMode;
  schema: SchemaTable[];
  inTransaction: boolean;
  /** Commits replayed from the log when the database was opened. */
  recovered: number;
}

export type Request =
  | { type: 'open' }
  | { type: 'run'; sql: string }
  | { type: 'compare'; sql: string; dropIndex: string; createIndex: string }
  | { type: 'reset' };

export interface Response {
  results: QueryView[];
  error: QueryError | null;
  state: DatabaseState;
}

export const ROW_LIMIT = 500;

/** Name given to a worker that replaces one the user stopped. */
export const AFTER_STOP = 'after-stop';
