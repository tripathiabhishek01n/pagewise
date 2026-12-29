// Copyright (c) 2026 Abhishek Tripathi. MIT License.
import { show } from './bind.ts';
import type { Bound } from './bind.ts';
import type { Actual } from './exec.ts';
import type { Alternative, IndexBound, Plan } from './plan.ts';

/** A plan node as plain data, ready for the CLI, the demo or JSON. */
export interface PlanReport {
  id: number;
  op: string;
  /** What the operator works on: a table, or a table and the index used. */
  target: string | null;
  details: Array<{ label: string; value: string }>;
  /** Totals over the whole query, so they can be compared with `actual`. */
  estimated: { rows: number; pages: number };
  actual: { rows: number; pages: number; misses: number; loops: number } | null;
  /** Estimated cost of this operator and everything below it. */
  cost: number;
  alternatives: Alternative[];
  /** Pages this operator read, with how often. */
  touched: Array<[page: number, times: number]>;
  children: PlanReport[];
}

/**
 * Describes a plan, with what really happened when `actuals` is given. The
 * planner's per-run estimates are scaled by how often each operator is expected
 * to run and by how much of its output a LIMIT is expected to use.
 */
export function describe(plan: Plan, actuals: ReadonlyMap<Plan, Actual> | null): PlanReport {
  let nextId = 0;
  const walk = (p: Plan, loops: number, share: number): PlanReport => {
    // Projection only computes output columns, so showing it would add a level without information.
    if (p.k === 'project') return walk(p.input, loops, share);
    const id = nextId++;
    const actual = actuals?.get(p);
    const text = label(p);
    return {
      id,
      ...text,
      estimated: { rows: p.est.rows * loops * share, pages: p.est.pages * loops * share },
      actual: actual ? { rows: actual.rows, pages: actual.io.fetches, misses: actual.io.misses, loops: actual.loops } : null,
      cost: p.est.total,
      alternatives: p.alternatives ?? [],
      touched: actual ? [...actual.io.touched] : [],
      children: below(p, loops, share),
    };
  };
  const below = (p: Plan, loops: number, share: number): PlanReport[] => {
    switch (p.k) {
      case 'values':
      case 'tableScan':
      case 'indexScan':
        return [];
      case 'nestedLoop':
        return [walk(p.left, loops, share), walk(p.right, loops * share * p.left.est.rows, 1)];
      case 'hashJoin':
        return [walk(p.probe, loops, share), walk(p.build, loops, 1)];
      case 'materialize':
        return [walk(p.input, 1, 1)];
      case 'sort':
      case 'aggregate':
        return [walk(p.input, loops, 1)];
      case 'limit':
        return [walk(p.input, loops, share * Math.min(1, (p.limit + p.offset) / Math.max(1, p.input.est.rows)))];
      default:
        return [walk(p.input, loops, share)];
    }
  };
  return walk(plan, 1, 1);
}

const list = (conditions: Bound[]): string => conditions.map((c) => show(c, 2)).join(' AND ');

function label(p: Plan): Pick<PlanReport, 'op' | 'target' | 'details'> {
  const details: PlanReport['details'] = [];
  const add = (name: string, value: string | false | null | undefined): void => {
    if (value) details.push({ label: name, value });
  };
  switch (p.k) {
    case 'values':
      return { op: 'Single row', target: null, details };
    case 'tableScan':
      add('Filter', list(p.filter));
      return { op: 'Full scan', target: named(p), details };
    case 'indexScan': {
      const columns = p.index ? p.index.columns : [p.table.rowidColumn];
      const column = (i: number): string => `${p.alias}.${p.table.columns[columns[i]].name}`;
      const bound = (b: IndexBound | null, op: string): string[] =>
        b ? [`${column(p.equal.length)} ${op}${b.inclusive ? '=' : ''} ${show(b.e, 5)}`] : [];
      add('Search', [...p.equal.map((e, i) => `${column(i)} = ${show(e, 5)}`), ...bound(p.low, '>'), ...bound(p.high, '<')].join(' AND '));
      add('Index', p.index ? `${p.index.name} (${columns.map((c) => p.table.columns[c].name).join(', ')})` : 'primary key');
      add('Table reads', p.covering && 'none, the index holds every column needed');
      add('Direction', p.reverse && 'backwards');
      add('Filter', list(p.filter));
      const op = p.index === null ? 'Key search' : p.covering ? 'Index-only scan' : 'Index scan';
      return { op, target: named(p), details };
    }
    case 'materialize':
      return { op: 'Keep in memory', target: null, details };
    case 'nestedLoop':
      add('Condition', list(p.on));
      add('Type', p.join === 'left' && 'left join');
      add('Method', p.indexed ? 'one index search per left row' : 'compare every pair');
      return { op: p.indexed ? 'Index nested loop' : 'Nested loop', target: null, details };
    case 'hashJoin':
      add('Match', p.probeKeys.map((k, i) => `${show(k, 5)} = ${show(p.buildKeys[i], 5)}`).join(' AND '));
      add('Condition', list(p.residual));
      add('Type', p.join === 'left' && 'left join');
      return { op: 'Hash join', target: null, details };
    case 'filter':
      add('Condition', list(p.conditions));
      return { op: 'Filter', target: null, details };
    case 'aggregate':
      add('Group by', p.groups.map((g) => show(g.e)).join(', '));
      add('Compute', p.aggregates.map((a) => `${a.fn}(${a.distinct ? 'DISTINCT ' : ''}${a.arg ? show(a.arg) : '*'})`).join(', '));
      return { op: 'Aggregate', target: null, details };
    case 'project':
      return { op: 'Project', target: null, details };
    case 'distinct':
      return { op: 'Distinct', target: null, details };
    case 'sort':
      add('Order by', p.keys.map((k) => `${k.label}${k.desc ? ' DESC' : ''}`).join(', '));
      add('Keeps', p.limit !== null && `the first ${p.limit} rows`);
      return { op: p.limit === null ? 'Sort' : `Top ${p.limit}`, target: null, details };
    case 'limit':
      add('Skips', p.offset > 0 && `${p.offset} rows`);
      return { op: Number.isFinite(p.limit) ? `Limit ${p.limit}` : 'Offset', target: null, details };
  }
}

function named(p: { table: { name: string }; alias: string }): string {
  return p.alias.toLowerCase() === p.table.name.toLowerCase() ? p.table.name : `${p.table.name} ${p.alias}`;
}

/** Estimates below one row are shown as one: a plan never expects literally nothing. */
export function roundEstimate(n: number): number {
  return n > 0 && n < 1 ? 1 : Math.round(n);
}

/** The plan as an indented outline, one line per operator plus one per detail. */
export function planText(report: PlanReport): string[] {
  const lines: string[] = [];
  const walk = (node: PlanReport, depth: number): void => {
    const pad = '  '.repeat(depth);
    const { estimated: est, actual } = node;
    const rows = `rows ${roundEstimate(est.rows)} est${actual ? `, ${actual.rows} actual` : ''}`;
    const reads = est.pages > 0 || (actual?.pages ?? 0) > 0;
    const pages = reads ? `; pages ${roundEstimate(est.pages)} est${actual ? `, ${actual.pages} actual` : ''}` : '';
    const loops = actual && actual.loops !== 1 ? `; ran ${actual.loops} times` : '';
    lines.push(`${pad}${node.op}${node.target ? ` on ${node.target}` : ''}  (${rows}${pages}${loops})`);
    for (const d of node.details) lines.push(`${pad}    ${d.label}: ${d.value}`);
    for (const c of node.children) walk(c, depth + 1);
  };
  walk(report, 0);
  return lines;
}
