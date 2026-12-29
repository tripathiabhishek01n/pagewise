// Copyright (c) 2026 Abhishek Tripathi. MIT License.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Client, Stopped } from './client.ts';
import { Editor } from './Editor.tsx';
import { count, milliseconds, plural } from './format.ts';
import { PlanDetail, PlanView, flatten } from './PlanView.tsx';
import { PRESETS } from './presets.ts';
import type { Preset } from './presets.ts';
import type { DatabaseState, QueryError, QueryView, Request } from './protocol.ts';
import { Results } from './Results.tsx';
import { TreeView } from './TreeView.tsx';

const SOURCE = 'https://github.com/tripathiabhishek01n/pagewise';
const PORTFOLIO = 'https://tripathiabhishek01n.github.io/';

interface Shown {
  results: QueryView[];
  /** The two results are one query without and with an index. */
  comparison: boolean;
}

export function App() {
  const client = useRef<Client>(null);
  const [state, setState] = useState<DatabaseState | null>(null);
  const [busy, setBusy] = useState(true);
  const [slow, setSlow] = useState(false);
  const [preset, setPreset] = useState<Preset | null>(PRESETS[0]);
  const [sql, setSql] = useState(PRESETS[0].sql);
  const [error, setError] = useState<QueryError | null>(null);
  const [shown, setShown] = useState<Shown>({ results: [], comparison: false });
  const [active, setActive] = useState(0);

  const send = useCallback(async (request: Request): Promise<void> => {
    client.current ??= new Client();
    setBusy(true);
    setSlow(false);
    const timer = setTimeout(() => setSlow(true), 600);
    try {
      const response = await client.current.send(request);
      setState(response.state);
      setError(response.error);
      if (response.results.length > 0) {
        setShown({ results: response.results, comparison: request.type === 'compare' && response.results.length === 2 });
        setActive(response.results.length - 1);
      }
    } catch (e) {
      const message =
        e instanceof Stopped ? 'Stopped. The database reopens from its log on the next run.' : e instanceof Error ? e.message : String(e);
      setError({ message, excerpt: null, span: null });
    } finally {
      clearTimeout(timer);
      setBusy(false);
      setSlow(false);
    }
  }, []);

  useEffect(() => {
    void send({ type: 'run', sql: PRESETS[0].sql });
    return () => client.current?.stop();
  }, [send]);

  const choose = (p: Preset): void => {
    setPreset(p);
    setSql(p.sql);
    void send(p.compare ? { type: 'compare', sql: p.sql, ...p.compare } : { type: 'run', sql: p.sql });
  };
  const run = (): void => {
    if (busy) return;
    const compare = preset?.compare;
    void send(compare ? { type: 'compare', sql, ...compare } : { type: 'run', sql });
  };
  const edit = (value: string): void => {
    setSql(value);
    setError(null);
    if (preset && value !== preset.sql) setPreset(null);
  };
  const reset = async (): Promise<void> => {
    await send({ type: 'reset' });
    choose(PRESETS[0]);
  };

  const result = shown.results[active];
  const status = busy ? 'Running' : error ? `Error: ${error.message}` : result ? `Done, ${plural(result.io.fetches, 'page')} read` : '';

  return (
    <>
      <header className="top">
        <h1>Pagewise</h1>
        <p>A SQL engine that shows which pages your query reads</p>
        <nav aria-label="Project links">
          <a href={SOURCE}>Source</a>
          <a href={PORTFOLIO}>Portfolio</a>
        </nav>
      </header>
      <p className="sr" role="status">
        {status}
      </p>
      <main>
        <section className="work" aria-label="Query">
          <div className="presets" role="group" aria-label="Example queries">
            {PRESETS.map((p) => (
              <button key={p.id} type="button" aria-pressed={preset?.id === p.id} disabled={busy} onClick={() => choose(p)}>
                {p.title}
              </button>
            ))}
          </div>
          {preset && <p className="note">{preset.note}</p>}
          <Editor value={sql} error={error} onChange={edit} onRun={run} />
          <div className="actions">
            {slow ? (
              <button type="button" className="primary" onClick={() => client.current?.stop()}>
                Stop
              </button>
            ) : (
              <button type="button" className="primary" disabled={busy} onClick={run}>
                {preset?.compare ? 'Run both' : 'Run'}
              </button>
            )}
            <span className="hint">Ctrl or Cmd + Enter</span>
            {state?.inTransaction && <span className="open-transaction">Transaction open</span>}
          </div>
          {error && (
            <div className="error" id="query-error">
              <p>{error.message}</p>
              {error.excerpt && <pre>{error.excerpt}</pre>}
            </div>
          )}
          {!shown.comparison && shown.results.length > 1 && (
            <div className="statements" role="group" aria-label="Statements in this script">
              {shown.results.map((r, i) => (
                <button key={i} type="button" aria-pressed={i === active} onClick={() => setActive(i)}>
                  <code>{r.sql.replace(/\s+/g, ' ')}</code>
                  <span>{r.columns.length ? plural(r.totalRows, 'row') : r.message}</span>
                </button>
              ))}
            </div>
          )}
          {result && <Results result={result} />}
        </section>
        <section className="insight" aria-label="How the query ran" aria-busy={busy}>
          {!result && <p className="message">{error ? 'Nothing has run yet.' : 'Building the sample bookshop...'}</p>}
          {result && shown.comparison && <Comparison results={shown.results} active={active} onSelect={setActive} />}
          {result && <Insight key={`${active}:${result.sql}`} result={result} compact={shown.comparison} />}
        </section>
        {state && <Schema state={state} busy={busy} onReset={() => void reset()} />}
      </main>
    </>
  );
}

function Comparison({ results, active, onSelect }: { results: QueryView[]; active: number; onSelect(i: number): void }) {
  const most = Math.max(...results.map((r) => r.io.fetches), 1);
  return (
    <div className="comparison" role="group" aria-label="Pages read without and with the index">
      {results.map((r, i) => (
        <button key={i} type="button" aria-pressed={i === active} onClick={() => onSelect(i)}>
          <span className="which">{i === 0 ? 'Without the index' : 'With the index'}</span>
          <span className="track">
            <span className="fill" style={{ width: `${(100 * r.io.fetches) / most}%` }} />
          </span>
          <span className="figure">
            <b>{count(r.io.fetches)}</b> pages
          </span>
        </button>
      ))}
    </div>
  );
}

function Insight({ result, compact }: { result: QueryView; compact: boolean }) {
  const { plan } = result;
  const operators = useMemo(() => (plan ? flatten(plan) : []), [plan]);
  // Start on the operator that read the most pages: usually the one worth understanding.
  const busiest = operators.reduce((a, b) => ((b.actual?.pages ?? 0) > (a.actual?.pages ?? 0) ? b : a), operators[0]);
  const [selected, setSelected] = useState(busiest?.id ?? 0);
  const node = operators.find((o) => o.id === selected) ?? operators[0];

  const touched = useMemo(() => {
    const pages = new Map<number, number>();
    for (const o of operators) for (const [id, times] of o.touched) pages.set(id, (pages.get(id) ?? 0) + times);
    return pages;
  }, [operators]);
  const trees = useMemo(() => {
    const reads = (t: (typeof result.trees)[number]): number => t.nodes.filter((n) => touched.has(n.id)).length;
    return result.trees.map((t) => ({ tree: t, read: reads(t) }));
  }, [result, touched]);
  const treeFor = (o: typeof node): string | undefined =>
    o ? trees.find(({ tree }) => o.touched.some(([id]) => tree.nodes.some((n) => n.id === id)))?.tree.name : undefined;
  const [treeName, setTreeName] = useState(() => treeFor(node));
  const shown = trees.find((t) => t.tree.name === treeName) ?? trees[0];

  const select = (id: number): void => {
    setSelected(id);
    const own = treeFor(operators.find((o) => o.id === id) ?? node);
    if (own) setTreeName(own);
  };

  return (
    <>
      {!compact && (
        <div className="summary">
          <p className="pages">
            <b>{count(result.io.fetches)}</b> {result.io.fetches === 1 ? 'page' : 'pages'} read
          </p>
          <p>
            {result.io.misses === 0
              ? 'All found in the buffer pool'
              : result.io.misses === result.io.fetches
                ? 'All read from storage, as the buffer pool was empty'
                : `${count(result.io.misses)} from storage, the rest from the buffer pool`}
            <br />
            Planned in {milliseconds(result.planMs)}, ran in {milliseconds(result.runMs)}
          </p>
        </div>
      )}
      {plan && node ? (
        <>
          <h2>Query plan</h2>
          <div className="plan-area">
            <PlanView plan={plan} selected={node.id} onSelect={select} />
            <PlanDetail node={node} />
          </div>
        </>
      ) : (
        <p className="message">{result.message || 'This statement has no plan'}.</p>
      )}
      {shown && (
        <>
          <h2>Pages touched</h2>
          <div className="trees" role="group" aria-label="Trees read by this query">
            {trees.map(({ tree, read }) => (
              <button key={tree.name} type="button" aria-pressed={tree.name === shown.tree.name} onClick={() => setTreeName(tree.name)}>
                <code>{tree.name}</code> {count(read)} of {count(tree.nodes.length)}
              </button>
            ))}
          </div>
          <p className="lead">
            The B+ tree of {shown.tree.kind === 'table' ? 'table' : 'index'} <code>{shown.tree.name}</code>. Solid blue pages were read, pale ones were not. The
            height of the fill is how full each 4 KB page is.
          </p>
          <TreeView tree={shown.tree} touched={touched} />
        </>
      )}
    </>
  );
}

function Schema({ state, busy, onReset }: { state: DatabaseState; busy: boolean; onReset(): void }) {
  return (
    <section className="schema" aria-label="Sample data">
      <details>
        <summary>Tables and indexes</summary>
        {state.schema.map((t) => (
          <div key={t.name}>
            <h3>
              <code>{t.name}</code> {plural(t.rows, 'row')}, {plural(t.pages, 'page')}
            </h3>
            <p>
              <code>{t.columns.map((c) => `${c.name} ${c.type}${c.primaryKey ? ' PRIMARY KEY' : ''}`).join(', ')}</code>
            </p>
            {t.indexes.map((i) => (
              <p key={i.name}>
                Index <code>{`${i.name} (${i.columns.join(', ')})`}</code>
              </p>
            ))}
          </div>
        ))}
      </details>
      <p>
        Sample data: an invented bookshop, generated from a fixed seed. The engine runs in this tab, in a Web Worker, with no server.{' '}
        {state.storage === 'browser' ? 'Your changes are saved in this browser.' : 'Changes last until you close this tab.'}
      </p>
      <button type="button" className="quiet" disabled={busy} onClick={onReset}>
        Reset the sample data
      </button>
    </section>
  );
}
