// Copyright (c) 2026 Abhishek Tripathi. MIT License.
import type { Bound } from './bind.ts';
import { FUNCTIONS, asciiLower, cast, integer } from './functions.ts';
import { compareText } from './values.ts';
import type { ExprType, Row, Value } from './values.ts';

/** Evaluates an expression against the current registers. */
export type Evaluate = (regs: Row) => Value;

/**
 * Turns a bound expression into nested closures. Truth values are 1, 0 and
 * NULL, following SQL's three-valued logic throughout.
 */
export function compile(e: Bound): Evaluate {
  switch (e.k) {
    case 'literal': {
      const { value } = e;
      return () => value;
    }
    case 'reg': {
      const { reg } = e;
      return (r) => r[reg];
    }
    case 'agg':
      throw new Error('An aggregate reached the expression compiler without being planned.');
    case 'neg': {
      const f = compile(e.e);
      return (r) => {
        const v = f(r) as number | null;
        return v === null ? null : v === 0 ? 0 : -v;
      };
    }
    case 'not': {
      const f = compile(e.e);
      return (r) => {
        const v = f(r);
        return v === null ? null : v ? 0 : 1;
      };
    }
    case 'and': {
      const l = compile(e.l);
      const r = compile(e.r);
      return (regs) => {
        const a = l(regs);
        if (a === 0) return 0;
        const b = r(regs);
        if (b === 0) return 0;
        return a === null || b === null ? null : 1;
      };
    }
    case 'or': {
      const l = compile(e.l);
      const r = compile(e.r);
      return (regs) => {
        const a = l(regs);
        if (a !== null && a !== 0) return 1;
        const b = r(regs);
        if (b !== null && b !== 0) return 1;
        return a === null || b === null ? null : 0;
      };
    }
    case 'compare':
      return compileCompare(e);
    case 'math':
      return compileMath(e);
    case 'concat': {
      const l = compile(e.l);
      const r = compile(e.r);
      const lt = e.l.type;
      const rt = e.r.type;
      return (regs) => {
        const a = l(regs);
        const b = r(regs);
        return a === null || b === null ? null : `${cast(a, 'TEXT', lt)}${cast(b, 'TEXT', rt)}`;
      };
    }
    case 'isnull': {
      const f = compile(e.e);
      return e.not ? (r) => (f(r) === null ? 0 : 1) : (r) => (f(r) === null ? 1 : 0);
    }
    case 'in':
      return compileIn(e);
    case 'like': {
      const f = compile(e.e);
      const p = compile(e.pattern);
      const { not } = e;
      let lastPattern: Value = null;
      let matches: (s: string) => boolean = () => false;
      return (r) => {
        const v = f(r);
        const pattern = p(r);
        if (v === null || pattern === null) return null;
        if (pattern !== lastPattern) {
          matches = likeMatcher(pattern as string);
          lastPattern = pattern;
        }
        return matches(v as string) !== not ? 1 : 0;
      };
    }
    case 'case': {
      const whens = e.whens.map((w) => ({ when: compile(w.when), then: compile(w.then) }));
      const otherwise = e.otherwise ? compile(e.otherwise) : () => null;
      return (r) => {
        for (const w of whens) if (w.when(r)) return w.then(r);
        return otherwise(r);
      };
    }
    case 'cast': {
      const f = compile(e.e);
      const from: ExprType = e.e.type;
      const { to } = e;
      return (r) => cast(f(r), to, from);
    }
    case 'call': {
      const args = e.args.map(compile);
      const { run, strict } = FUNCTIONS[e.name];
      return (r) => {
        const values = args.map((a) => a(r));
        return strict && values.includes(null) ? null : run(values);
      };
    }
  }
}

/** A condition for WHERE, ON and HAVING, where NULL counts as "no". */
export function compileTest(conditions: readonly Bound[]): ((regs: Row) => boolean) | null {
  if (conditions.length === 0) return null;
  const tests = conditions.map(compile);
  return (r) => {
    for (const t of tests) if (!t(r)) return false;
    return true;
  };
}

function compileCompare(e: Extract<Bound, { k: 'compare' }>): Evaluate {
  const l = compile(e.l);
  const r = compile(e.r);
  const test = (() => {
    switch (e.op) {
      case '=':
        return (c: number) => c === 0;
      case '<>':
        return (c: number) => c !== 0;
      case '<':
        return (c: number) => c < 0;
      case '<=':
        return (c: number) => c <= 0;
      case '>':
        return (c: number) => c > 0;
      case '>=':
        return (c: number) => c >= 0;
    }
  })();
  return (regs) => {
    const a = l(regs);
    const b = r(regs);
    if (a === null || b === null) return null;
    // The binder guarantees both sides are numbers or both are text.
    if (a === b) return test(0) ? 1 : 0;
    const less = typeof a === 'number' ? a < (b as number) : compareText(a, b as string) < 0;
    return test(less ? -1 : 1) ? 1 : 0;
  };
}

function compileMath(e: Extract<Bound, { k: 'math' }>): Evaluate {
  const l = compile(e.l);
  const r = compile(e.r);
  const exact = e.type === 'INTEGER';
  const run = ((): ((a: number, b: number) => Value) => {
    switch (e.op) {
      case '+':
        return (a, b) => a + b;
      case '-':
        return (a, b) => a - b;
      case '*':
        return (a, b) => a * b;
      case '/':
        // Subtracting the remainder first keeps integer division exact near 2^53.
        return exact ? (a, b) => (b === 0 ? null : (a - (a % b)) / b) : (a, b) => (b === 0 ? null : a / b);
      case '%':
        return (a, b) => (b === 0 ? null : a % b);
    }
  })();
  return (regs) => {
    const a = l(regs);
    const b = r(regs);
    if (a === null || b === null) return null;
    const v = run(a as number, b as number) as number | null;
    if (v === null) return null;
    if (exact) return integer(v);
    return Number.isNaN(v) ? null : v === 0 ? 0 : v;
  };
}

/** `x IN (a, NULL)` is true if x = a and otherwise unknown, never false. */
function compileIn(e: Extract<Bound, { k: 'in' }>): Evaluate {
  const f = compile(e.e);
  const hit = e.not ? 0 : 1;
  const miss = e.not ? 1 : 0;
  if (e.list.every((x) => x.k === 'literal')) {
    const values = new Set(e.list.map((x) => (x.k === 'literal' ? x.value : null)));
    const hasNull = values.delete(null);
    return (r) => {
      const v = f(r);
      if (v === null) return null;
      return values.has(v) ? hit : hasNull ? null : miss;
    };
  }
  const list = e.list.map(compile);
  return (r) => {
    const v = f(r);
    if (v === null) return null;
    let unknown = false;
    for (const item of list) {
      const x = item(r);
      if (x === null) unknown = true;
      else if (x === v) return hit;
    }
    return unknown ? null : miss;
  };
}

/**
 * LIKE with % and _, ignoring case for ASCII letters only, as SQLite does.
 * Greedy matching with a single backtrack point: at worst pattern x text steps.
 */
export function likeMatcher(pattern: string): (s: string) => boolean {
  const p = [...asciiLower(pattern)];
  return (raw) => {
    const s = [...asciiLower(raw)];
    let i = 0;
    let j = 0;
    let star = -1;
    let mark = 0;
    while (i < s.length) {
      if (j < p.length && p[j] === '%') {
        star = j++;
        mark = i;
      } else if (j < p.length && (p[j] === '_' || p[j] === s[i])) {
        i++;
        j++;
      } else if (star >= 0) {
        j = star + 1;
        i = ++mark;
      } else {
        return false;
      }
    }
    while (p[j] === '%') j++;
    return j === p.length;
  };
}
