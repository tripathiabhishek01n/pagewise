// Copyright (c) 2026 Abhishek Tripathi. MIT License.
import { useEffect, useMemo, useState } from 'react';
import type { KeyboardEvent, PointerEvent } from 'react';
import type { TreeNode, TreeSnapshot } from '../engine/index.ts';
import { count, plural, useWidth } from './format.ts';

interface Props {
  tree: TreeSnapshot;
  /** Page id to number of reads. */
  touched: ReadonlyMap<number, number>;
}

const PARENT_HEIGHT = 34;
const LEVEL_GAP = 74;
const LEAF_HEIGHT = 58;

/**
 * Draws a B+ tree level by level. Every page is on screen: leaves share the
 * width evenly, and each is filled as far as the page really is.
 */
export function TreeView({ tree, touched }: Props) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const levels = useMemo(() => {
    const byId = new Map(tree.nodes.map((n) => [n.id, n]));
    const out: TreeNode[][] = [[tree.nodes[0]]];
    while (out[out.length - 1][0].children.length) {
      out.push(out[out.length - 1].flatMap((n) => n.children.map((id) => byId.get(id)).filter((c) => c !== undefined)));
    }
    return out;
  }, [tree]);
  const leaves = levels[levels.length - 1];
  const firstRead = Math.max(0, leaves.findIndex((n) => touched.has(n.id)));
  const [at, setAt] = useState(firstRead);
  useEffect(() => setAt(firstRead), [tree, firstRead]);

  const step = width / leaves.length;
  const gap = step > 14 ? 3 : step > 6 ? 1.5 : 0.6;
  const leafTop = (levels.length - 1) * (PARENT_HEIGHT + LEVEL_GAP);
  const height = leafTop + LEAF_HEIGHT;
  const current = leaves[Math.min(at, leaves.length - 1)];

  /** Horizontal box of a parent page, centred over its share of the width. */
  const box = (level: number, i: number): { x: number; w: number } => {
    const share = width / levels[level].length;
    const w = Math.min(share - 6, level === 0 ? 320 : 120);
    return { x: share * i + (share - w) / 2, w };
  };

  const onPointer = (event: PointerEvent<SVGSVGElement>): void => {
    const { left } = event.currentTarget.getBoundingClientRect();
    setAt(Math.max(0, Math.min(leaves.length - 1, Math.floor((event.clientX - left) / step))));
  };
  const onKeyDown = (event: KeyboardEvent): void => {
    const move: Record<string, number> = { ArrowRight: at + 1, ArrowLeft: at - 1, Home: 0, End: leaves.length - 1 };
    if (!(event.key in move)) return;
    event.preventDefault();
    setAt(Math.max(0, Math.min(leaves.length - 1, move[event.key])));
  };

  return (
    <div ref={ref} className="tree">
      {width > 0 && (
        <svg
          width={width}
          height={height}
          tabIndex={0}
          role="slider"
          aria-label={`Leaf pages of ${tree.name}`}
          aria-valuemin={1}
          aria-valuemax={leaves.length}
          aria-valuenow={at + 1}
          aria-valuetext={pageText(current, touched, tree)}
          onPointerMove={onPointer}
          onPointerDown={onPointer}
          onKeyDown={onKeyDown}
        >
          {/* Unread links first, so the read ones are drawn on top of them. */}
          {[false, true].map((read) => (
            <g key={String(read)} className={read ? 'link read' : 'link'}>
              {levels.slice(1).flatMap((children, l) => {
                const parents = levels[l];
                let index = 0;
                return parents.flatMap((p, pi) => {
                  const { x, w } = box(l, pi);
                  const y = l * (PARENT_HEIGHT + LEVEL_GAP) + PARENT_HEIGHT;
                  return p.children.map((id, ci) => {
                    const i = index++;
                    if (touched.has(id) !== read) return null;
                    const target = l + 1 === levels.length - 1 ? step * (i + 0.5) : box(l + 1, i).x + box(l + 1, i).w / 2;
                    const from = x + (w * (ci + 0.5)) / p.children.length;
                    return <line key={children[i].id} x1={from} y1={y} x2={target} y2={y + LEVEL_GAP} />;
                  });
                });
              })}
            </g>
          ))}
          {levels.slice(0, -1).map((nodes, l) =>
            nodes.map((n, i) => {
              const { x, w } = box(l, i);
              const y = l * (PARENT_HEIGHT + LEVEL_GAP);
              return (
                <g key={n.id} className={touched.has(n.id) ? 'parent read' : 'parent'}>
                  <rect x={x} y={y} width={w} height={PARENT_HEIGHT} />
                  {w > 100 && (
                    <text x={x + w / 2} y={y + 22} textAnchor="middle">
                      {l === 0 ? `Root page ${n.id}, ${plural(n.children.length, 'child', 'children')}` : `Page ${n.id}`}
                    </text>
                  )}
                </g>
              );
            }),
          )}
          {leaves.map((n, i) => {
            const w = Math.max(0.8, Math.min(step - gap, 90));
            const x = step * i + (step - w) / 2;
            const filled = LEAF_HEIGHT * n.fill;
            return (
              <g key={n.id} className={`leaf${touched.has(n.id) ? ' read' : ''}`}>
                <rect className="room" x={x} y={leafTop} width={w} height={LEAF_HEIGHT} />
                <rect className="used" x={x} y={leafTop + LEAF_HEIGHT - filled} width={w} height={filled} />
              </g>
            );
          })}
          <rect className="cursor" x={step * at + 0.5} y={leafTop - 3} width={Math.max(3, step - 1)} height={LEAF_HEIGHT + 6} />
        </svg>
      )}
      <p className="page-info">{pageText(current, touched, tree)}</p>
    </div>
  );
}

function pageText(n: TreeNode, touched: ReadonlyMap<number, number>, tree: TreeSnapshot): string {
  const times = touched.get(n.id);
  const read = times === undefined ? 'not read' : times === 1 ? 'read once' : `read ${count(times)} times`;
  const range = n.keys ? `, ${tree.keyColumns[0]} ${short(n.first[0])} to ${short(n.last[0])}` : '';
  return `Page ${n.id}: ${read}. ${plural(n.keys, tree.kind === 'table' ? 'row' : 'entry', tree.kind === 'table' ? 'rows' : 'entries')}${range}. ${Math.round(n.fill * 100)}% full.`;
}

const short = (v: unknown): string => {
  const s = v === null ? 'NULL' : String(v);
  return s.length > 24 ? `${s.slice(0, 22)}...` : s;
};
