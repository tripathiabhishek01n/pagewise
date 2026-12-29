// Copyright (c) 2026 Abhishek Tripathi. MIT License.
/** A half-open range of character offsets into the SQL text. */
export interface Span {
  start: number;
  end: number;
}

/** Every problem the engine reports about a statement, with its position when one is known. */
export class SqlError extends Error {
  readonly span: Span | null;
  readonly line: number | null;
  readonly column: number | null;
  /** The bare message, without the position suffix. */
  readonly reason: string;
  /** The offending source line with a caret under the problem. */
  readonly excerpt: string | null;

  constructor(reason: string, sql?: string, span?: Span | null) {
    if (sql === undefined || !span) {
      super(reason);
      this.span = null;
      this.line = null;
      this.column = null;
      this.excerpt = null;
    } else {
      const before = sql.slice(0, span.start);
      const line = before.split('\n').length;
      const lineStart = before.lastIndexOf('\n') + 1;
      const column = span.start - lineStart + 1;
      super(`${reason} (line ${line}, column ${column})`);
      const nextBreak = sql.indexOf('\n', lineStart);
      const text = sql.slice(lineStart, nextBreak === -1 ? undefined : nextBreak).replace(/\r$/, '');
      const width = Math.max(1, Math.min(span.end - span.start, text.length - column + 1));
      this.span = span;
      this.line = line;
      this.column = column;
      this.excerpt = `${text}\n${' '.repeat(column - 1)}${'^'.repeat(width)}`;
    }
    this.name = 'SqlError';
    this.reason = reason;
  }
}

/** The closest candidate to a misspelt name, or null when nothing is close enough to suggest. */
export function closest(name: string, candidates: Iterable<string>): string | null {
  let best: string | null = null;
  let bestDistance = Math.max(1, Math.floor(name.length / 3)) + 1;
  for (const candidate of candidates) {
    const d = editDistance(name.toLowerCase(), candidate.toLowerCase());
    if (d < bestDistance) {
      best = candidate;
      bestDistance = d;
    }
  }
  return best;
}

/** Edits needed to turn one word into the other, counting two swapped letters as a single edit. */
function editDistance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const same = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + same);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[a.length][b.length];
}
