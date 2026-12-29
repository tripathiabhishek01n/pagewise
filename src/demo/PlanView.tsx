// Copyright (c) 2026 Abhishek Tripathi. MIT License.
import { useMemo } from 'react';
import type { CSSProperties } from 'react';
import type { PlanReport } from '../engine/index.ts';
import { count, estimate, plural, useWidth } from './format.ts';

interface Props {
  plan: PlanReport;
  selected: number;
  onSelect(id: number): void;
}

const NODE_WIDTH = 206;
const COLUMN_GAP = 8;
const ROW_GAP = 30;
const SHORT = 62;
const TALL = 86;

interface Placed {
  node: PlanReport;
  x: number;
  y: number;
  height: number;
  parent: Placed | null;
}

export const flatten = (p: PlanReport): PlanReport[] => [p, ...p.children.flatMap(flatten)];
export const readsPages = (p: PlanReport): boolean => p.estimated.pages > 0 || (p.actual?.pages ?? 0) > 0;
const nodeHeight = (p: PlanReport): number => (readsPages(p) ? TALL : SHORT);

/** Leaves take one column each, parents sit centred over their inputs, and each level is as tall as its tallest node. */
function layout(root: PlanReport): { nodes: Placed[]; width: number; height: number } {
  const heights: number[] = [];
  const measure = (p: PlanReport, depth: number): void => {
    heights[depth] = Math.max(heights[depth] ?? 0, nodeHeight(p));
    p.children.forEach((c) => measure(c, depth + 1));
  };
  measure(root, 0);
  const tops = heights.map((_, i) => heights.slice(0, i).reduce((sum, h) => sum + h + ROW_GAP, 0));
  const nodes: Placed[] = [];
  let column = 0;
  const place = (p: PlanReport, depth: number, parent: Placed | null): Placed => {
    const placed: Placed = { node: p, x: 0, y: tops[depth], height: nodeHeight(p), parent };
    nodes.push(placed);
    const inputs = p.children.map((c) => place(c, depth + 1, placed));
    placed.x = inputs.length ? (inputs[0].x + inputs[inputs.length - 1].x) / 2 : column++ * (NODE_WIDTH + COLUMN_GAP);
    return placed;
  };
  place(root, 0, null);
  const last = heights.length - 1;
  return { nodes, width: column * (NODE_WIDTH + COLUMN_GAP) - COLUMN_GAP, height: tops[last] + heights[last] };
}

/** Four steps of one colour, by an operator's share of all pages read. */
function heat(pages: number, total: number): string {
  const share = total ? pages / total : 0;
  return pages === 0 ? 'heat-0' : share < 0.15 ? 'heat-1' : share < 0.4 ? 'heat-2' : 'heat-3';
}

const thickness = (rows: number): number => Math.min(14, 1.5 + Math.log2(1 + rows));

/** How far an estimate missed, or null while it is close enough not to matter. */
export function misestimate(p: PlanReport): { factor: number; high: boolean } | null {
  if (!p.actual) return null;
  const est = Math.max(1, p.estimated.rows);
  const act = Math.max(1, p.actual.rows);
  const factor = Math.max(est / act, act / est);
  return factor >= 3 && Math.abs(est - act) >= 10 ? { factor, high: est > act } : null;
}

export function PlanView({ plan, selected, onSelect }: Props) {
  const [ref, available] = useWidth<HTMLDivElement>();
  const { nodes, width, height } = useMemo(() => layout(plan), [plan]);
  const total = flatten(plan).reduce((n, p) => n + (p.actual?.pages ?? 0), 0);

  const button = (node: PlanReport, style?: CSSProperties) => (
    <button
      type="button"
      className={`node ${heat(node.actual?.pages ?? 0, total)}`}
      style={style}
      aria-pressed={node.id === selected}
      onClick={() => onSelect(node.id)}
    >
      <NodeText node={node} />
    </button>
  );

  // Too narrow for the drawing: the same nodes as an indented outline.
  const outline = (node: PlanReport) => (
    <li key={node.id}>
      {button(node)}
      {node.children.length > 0 && <ul>{node.children.map(outline)}</ul>}
    </li>
  );

  const narrow = width > available;
  return (
    <div ref={ref} className="plan">
      <p className="lead">
        {narrow ? 'Each operator takes its rows from the ones indented below it.' : 'Rows flow upwards; thicker lines carry more.'} Darker blue means a larger share
        of the pages read.
      </p>
      {available === 0 ? null : narrow ? (
        <ul className="outline">{outline(plan)}</ul>
      ) : (
        <div className="drawing" style={{ width, height }}>
          <svg width={width} height={height} aria-hidden="true">
            {nodes.map(({ node, x, y, parent }) => {
              if (!parent) return null;
              const from = { x: x + NODE_WIDTH / 2, y };
              const to = { x: parent.x + NODE_WIDTH / 2, y: parent.y + parent.height };
              const middle = to.y + (y - to.y) / 2;
              return (
                <path
                  key={node.id}
                  d={`M${from.x} ${from.y} C${from.x} ${middle} ${to.x} ${middle} ${to.x} ${to.y}`}
                  strokeWidth={thickness(node.actual?.rows ?? node.estimated.rows)}
                />
              );
            })}
          </svg>
          {nodes.map(({ node, x, y, height: h }) => (
            <div key={node.id} className="place" style={{ left: x, top: y, width: NODE_WIDTH, height: h }}>
              {button(node)}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function NodeText({ node }: { node: PlanReport }) {
  const { actual, estimated } = node;
  const off = misestimate(node);
  return (
    <>
      <span className="node-title">
        {node.op}
        {node.target && <code> {node.target}</code>}
      </span>
      <span className="node-line">
        <b>{actual ? plural(actual.rows, 'row') : 'not run'}</b> <span className={off ? 'off' : undefined}>est. {estimate(estimated.rows)}</span>
      </span>
      {readsPages(node) && (
        <span className="node-line">
          <b>{actual ? plural(actual.pages, 'page') : 'not run'}</b> <span>est. {estimate(estimated.pages)}</span>
        </span>
      )}
    </>
  );
}

/** Everything known about the selected operator, including what the planner turned down. */
export function PlanDetail({ node }: { node: PlanReport }) {
  const off = misestimate(node);
  const top = Math.max(...node.alternatives.map((a) => a.cost), 1);
  return (
    <aside className="detail" aria-label="Selected operator">
      <h3>
        {node.op}
        {node.target && <code> {node.target}</code>}
      </h3>
      <dl>
        {node.details.map((d) => (
          <div key={d.label}>
            <dt>{d.label}</dt>
            <dd>{/^(Table reads|Direction|Type|Method|Keeps|Skips)$/.test(d.label) ? d.value : <code>{d.value}</code>}</dd>
          </div>
        ))}
        {node.actual && node.actual.loops !== 1 && (
          <div>
            <dt>Ran</dt>
            <dd>{plural(node.actual.loops, 'time')}</dd>
          </div>
        )}
      </dl>
      {off && (
        <p className="off-note">
          The row estimate was {off.factor < 10 ? off.factor.toFixed(1) : count(Math.round(off.factor))} times too {off.high ? 'high' : 'low'}.
        </p>
      )}
      {node.alternatives.length > 1 && (
        <>
          <h4>What the planner compared</h4>
          <ul className="options">
            {node.alternatives.map((a) => (
              <li key={a.label} className={a.chosen ? 'chosen' : undefined}>
                <span>
                  {a.label}
                  {a.chosen && ' (chosen)'}
                </span>
                <span className="cost">cost {a.cost < 10 ? a.cost.toFixed(1) : estimate(a.cost)}</span>
                <span className="bar" style={{ width: `${Math.max(1.5, (100 * a.cost) / top)}%` }} />
              </li>
            ))}
          </ul>
          <p className="hint">Cost 1 is about one page read. Row handling adds a little.</p>
        </>
      )}
    </aside>
  );
}
