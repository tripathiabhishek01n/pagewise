// Copyright (c) 2026 Abhishek Tripathi. MIT License.
import { useMemo } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import { RESERVED, SOFT_KEYWORDS, scan } from '../engine/lexer.ts';
import type { Token } from '../engine/lexer.ts';
import type { QueryError } from './protocol.ts';

interface Props {
  value: string;
  error: QueryError | null;
  onChange(value: string): void;
  onRun(): void;
}

const FUNCTION_WORDS = /^(COUNT|SUM|AVG|MIN|MAX|ABS|LENGTH|LOWER|UPPER|TRIM|SUBSTR|ROUND|COALESCE|IFNULL|NULLIF)$/;

function tokenClass(t: Token): string | undefined {
  if (t.kind === 'word') {
    if (RESERVED.has(t.upper) || SOFT_KEYWORDS.has(t.upper)) return 'tok-keyword';
    return FUNCTION_WORDS.test(t.upper) ? 'tok-function' : undefined;
  }
  if (t.kind === 'string' || t.kind === 'number') return 'tok-value';
  if (t.kind === 'comment') return 'tok-comment';
  return t.kind === 'bad' ? 'tok-bad' : undefined;
}

/** A plain textarea with the coloured text drawn underneath it, using the engine's own tokenizer. */
export function Editor({ value, error, onChange, onRun }: Props) {
  const coloured = useMemo(() => {
    const out: ReactNode[] = [];
    let at = 0;
    const span = error?.span;
    for (const t of scan(value, true)) {
      if (t.start > at) out.push(value.slice(at, t.start));
      const wrong = span && t.start < span.end && t.end > span.start;
      const className = [tokenClass(t), wrong ? 'tok-wrong' : ''].filter(Boolean).join(' ');
      const text = value.slice(t.start, t.end);
      out.push(
        className ? (
          <span key={t.start} className={className}>
            {text}
          </span>
        ) : (
          text
        ),
      );
      at = t.end;
    }
    return out;
  }, [value, error]);

  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      onRun();
    }
  };

  return (
    <div className="editor">
      <pre aria-hidden="true">
        {coloured}
        {'\n'}
      </pre>
      <textarea
        aria-label="SQL"
        aria-invalid={error !== null}
        aria-describedby={error ? 'query-error' : undefined}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={onKeyDown}
        spellCheck={false}
        autoCapitalize="off"
        autoComplete="off"
        autoCorrect="off"
      />
    </div>
  );
}
