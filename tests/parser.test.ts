// Copyright (c) 2026 Abhishek Tripathi. MIT License.
import { describe, expect, it } from 'vitest';
import type { Expr } from '../src/engine/ast.ts';
import { SqlError } from '../src/engine/errors.ts';
import { scan } from '../src/engine/lexer.ts';
import { parse } from '../src/engine/parser.ts';

/** Fully parenthesised form, to make precedence visible. */
function shape(e: Expr): string {
  switch (e.k) {
    case 'literal': return e.value === null ? 'NULL' : JSON.stringify(e.value);
    case 'column': return e.table ? `${e.table}.${e.name}` : e.name;
    case 'param': return `?${e.index}`;
    case 'unary': return `(${e.op} ${shape(e.e)})`;
    case 'binary': return `(${shape(e.l)} ${e.op} ${shape(e.r)})`;
    case 'isnull': return `(${shape(e.e)} is${e.not ? ' not' : ''} null)`;
    case 'between': return `(${shape(e.e)}${e.not ? ' not' : ''} between ${shape(e.low)} and ${shape(e.high)})`;
    case 'in': return `(${shape(e.e)}${e.not ? ' not' : ''} in ${e.list.map(shape).join(',')})`;
    case 'like': return `(${shape(e.e)}${e.not ? ' not' : ''} like ${shape(e.pattern)})`;
    case 'cast': return `cast(${shape(e.e)} ${e.to})`;
    case 'call': return `${e.name}(${e.star ? '*' : e.args.map(shape).join(',')})`;
    case 'case': return 'case';
  }
}

function expression(text: string): string {
  const { statement } = parse(`SELECT ${text}`)[0];
  if (statement.k !== 'select' || statement.items[0].k !== 'expr') throw new Error('not an expression');
  return shape(statement.items[0].e);
}

describe('expression precedence', () => {
  it.each([
    ['1 + 2 * 3', '(1 + (2 * 3))'],
    ['1 - 2 - 3', '((1 - 2) - 3)'],
    ['a OR b AND NOT c = d', '(a OR (b AND (NOT (c = d))))'],
    ['NOT a AND b', '((NOT a) AND b)'],
    ['a < b = c > d', '((a < b) = (c > d))'],
    ['x BETWEEN 1 AND 2 AND y', '((x between 1 and 2) AND y)'],
    ['x NOT BETWEEN 1 + 1 AND 2 * 2 OR y', '((x not between (1 + 1) and (2 * 2)) OR y)'],
    ['a || b + c', '((a || b) + c)'],
    ['-a * b', '((- a) * b)'],
    ['- - 1', '(- (- 1))'],
    ["a NOT LIKE 'x%' AND b NOT IN (1, 2)", '((a not like "x%") AND (b not in 1,2))'],
    ['a + 1 IS NOT NULL', '((a + 1) is not null)'],
    ['(1 + 2) * 3', '((1 + 2) * 3)'],
    ['count(*) > t.n', '(COUNT(*) > t.n)'],
    ['1.5e3 + .5', '(1500 + 0.5)'],
    ["'it''s'", '"it\'s"'],
  ])('%s', (input, expected) => expect(expression(input)).toBe(expected));
});

describe('syntax errors point at the problem', () => {
  it.each([
    ['SELECT', 1, 7, 'Expected an expression, found the end of the input'],
    ['SELECT a\nFROM t\nWHERE a = = 1', 3, 11, 'Expected an expression, found "="'],
    ['SELECT a FRM t', 1, 14, 'Expected the end of the statement, found "t"'],
    ['SELEC a', 1, 1, 'did you mean SELECT?'],
    ["SELECT 'abc", 1, 8, 'This string is never closed'],
    ['SELECT a /* b', 1, 10, 'never closed'],
    ['SELECT 12abc', 1, 8, '"12abc" is not a valid number'],
    ['SELECT a $ b', 1, 10, 'Unexpected character "$"'],
    ['SELECT (1 + 2', 1, 14, 'Expected ")" to close the parenthesis, found the end of the input'],
    ['CREATE TABLE t (a VARCHAR)', 1, 19, '"VARCHAR" is not a column type; use INTEGER, REAL or TEXT'],
    ['CREATE TABLE t (a INTEGER', 1, 26, 'Expected ")"'],
    ['CREATE TABLE order (a INTEGER)', 1, 14, 'found the keyword ORDER; quote it as "order"'],
    ['INSERT INTO t VALUES (1, 2', 1, 27, 'Expected ")" or "," in the row of values'],
    ['SELECT * FROM a JOIN b WHERE 1', 1, 24, 'Expected ON with the join condition'],
    ['SELECT a FROM t GROUP a', 1, 23, 'Expected BY'],
    ['SELECT 99999999999999999999', 1, 8, 'outside the supported range'],
    ['UPDATE t SET a 1', 1, 16, 'Expected "="'],
    ['SELECT a FROM t; DELETE t', 1, 25, 'Expected FROM'],
  ])('%s', (sql, line, column, message) => {
    let error: unknown;
    try {
      parse(sql);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(SqlError);
    const e = error as SqlError;
    expect(e.message).toContain(message);
    expect([e.line, e.column]).toEqual([line, column]);
  });

  it('shows the source line with a caret under the token', () => {
    try {
      parse('SELECT a,\n  b c d\nFROM t');
      expect.unreachable();
    } catch (e) {
      expect((e as SqlError).excerpt).toBe('  b c d\n      ^');
    }
  });

  it.each([
    ['SELECT a FROM t UNION SELECT b FROM t', 'UNION'],
    ['WITH x AS (SELECT 1) SELECT 1', 'WITH'],
    ['SELECT a FROM t WHERE a IN (SELECT 1)', 'Subqueries'],
    ['SELECT (SELECT 1)', 'Subqueries'],
    ['SELECT * FROM (SELECT 1)', 'Subqueries'],
    ['SELECT a FROM t WHERE EXISTS (SELECT 1)', 'Subqueries'],
    ['SELECT SUM(a) OVER () FROM t', 'Window functions'],
    ['SELECT * FROM a RIGHT JOIN b ON 1', 'RIGHT JOIN'],
    ['CREATE TABLE t (a INTEGER REFERENCES b)', 'Foreign keys'],
    ['ALTER TABLE t ADD b TEXT', 'ALTER TABLE'],
  ])('names the unsupported feature: %s', (sql, feature) => expect(() => parse(sql)).toThrow(new RegExp(`${feature}.*not supported`)));

  it('refuses absurd nesting instead of overflowing the stack', () => {
    expect(() => parse(`SELECT ${'('.repeat(5000)}1`)).toThrow(/nested too deeply/);
  });
});

describe('tolerant scanning for the editor', () => {
  it('never throws and covers all non-space text', () => {
    for (const sql of ["SELECT 'open", '/* open', '12ab $ "x', 'a--b\nc', '""']) {
      const tokens = scan(sql, true);
      expect(tokens.map((t) => sql.slice(t.start, t.end)).join('').replace(/\s/g, '')).toBe(sql.replace(/\s/g, ''));
    }
  });
});
