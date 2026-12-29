// Copyright (c) 2026 Abhishek Tripathi. MIT License.
import { SqlError } from './errors.ts';
import type { Span } from './errors.ts';

export type TokenKind = 'word' | 'quoted' | 'number' | 'string' | 'op' | 'param' | 'comment' | 'bad' | 'eof';

export interface Token extends Span {
  kind: TokenKind;
  /** Source text; for strings and quoted names, the unescaped content. */
  text: string;
  /** Upper-cased text of a bare word, empty for everything else. */
  upper: string;
}

/** Words that cannot be used as a bare alias or name. */
export const RESERVED = new Set(
  `ALL AND AS ASC BETWEEN BY CASE CAST CREATE CROSS DELETE DESC DISTINCT DROP ELSE END EXISTS EXCEPT FROM FULL GROUP
   HAVING IN INDEX INNER INSERT INTERSECT INTO IS JOIN LEFT LIKE LIMIT NATURAL NOT NULL OFFSET ON OR ORDER OUTER PRIMARY
   RIGHT SELECT SET TABLE THEN UNION UNIQUE UPDATE USING VALUES WHEN WHERE WITH`.split(/\s+/),
);

/** Words the editor colours in addition to the reserved ones. */
export const SOFT_KEYWORDS = new Set(
  `ANALYZE BEGIN COMMIT DEFAULT EXPLAIN FALSE IF INTEGER INT KEY REAL ROLLBACK TEXT TRANSACTION TRUE`.split(/\s+/),
);

const isDigit = (c: string): boolean => c >= '0' && c <= '9';
const isWordStart = (c: string): boolean => /[A-Za-z_\u0080-\uffff]/.test(c);
const isWord = (c: string): boolean => isWordStart(c) || isDigit(c);
const TWO_CHAR = new Set(['<=', '>=', '<>', '!=', '==', '||']);

/**
 * Splits SQL into tokens, comments included. With `tolerant` set, malformed
 * input becomes a `bad` token instead of an error, which is what an editor needs
 * while the user is still typing.
 */
export function scan(sql: string, tolerant = false): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const push = (kind: TokenKind, start: number, end: number, text = sql.slice(start, end)): void => {
    tokens.push({ kind, start, end, text, upper: kind === 'word' ? text.toUpperCase() : '' });
    i = end;
  };
  const bad = (message: string, start: number, end: number, shown = end): void => {
    if (!tolerant) throw new SqlError(message, sql, { start, end: shown });
    push('bad', start, end);
  };

  while (i < sql.length) {
    const c = sql[i];
    const start = i;
    if (/\s/.test(c)) {
      i++;
    } else if (c === '-' && sql[i + 1] === '-') {
      const end = sql.indexOf('\n', i);
      push('comment', start, end === -1 ? sql.length : end);
    } else if (c === '/' && sql[i + 1] === '*') {
      const end = sql.indexOf('*/', i + 2);
      if (end === -1) bad('This comment is never closed; expected */', start, sql.length, start + 2);
      else push('comment', start, end + 2);
    } else if (c === "'" || c === '"') {
      let j = i + 1;
      let text = '';
      let closed = false;
      while (j < sql.length) {
        if (sql[j] === c) {
          if (sql[j + 1] !== c) {
            closed = true;
            break;
          }
          j++;
        }
        text += sql[j++];
      }
      if (!closed) bad(c === "'" ? 'This string is never closed' : 'This quoted name is never closed', start, sql.length, start + 1);
      else if (c === '"' && text === '') bad('A quoted name cannot be empty', start, j + 1);
      else push(c === "'" ? 'string' : 'quoted', start, j + 1, text);
    } else if (isDigit(c) || (c === '.' && isDigit(sql[i + 1] ?? ''))) {
      const match = /^(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?/.exec(sql.slice(i, i + 400));
      let end = i + (match ? match[0].length : 1);
      if (end < sql.length && isWord(sql[end])) {
        while (end < sql.length && isWord(sql[end])) end++;
        bad(`"${sql.slice(start, end)}" is not a valid number`, start, end);
      } else {
        push('number', start, end);
      }
    } else if (isWordStart(c)) {
      let j = i + 1;
      while (j < sql.length && isWord(sql[j])) j++;
      push('word', start, j);
    } else if (c === '?') {
      push('param', start, i + 1);
    } else if (TWO_CHAR.has(sql.slice(i, i + 2))) {
      push('op', start, i + 2);
    } else if ('+-*/%=<>(),.;'.includes(c)) {
      push('op', start, i + 1);
    } else {
      bad(`Unexpected character "${c}"`, start, i + 1);
    }
  }
  tokens.push({ kind: 'eof', start: sql.length, end: sql.length, text: '', upper: '' });
  return tokens;
}
