// Copyright (c) 2026 Abhishek Tripathi. MIT License.
import type { AggregateName, Bound } from './bind.ts';
import type { IndexInfo, TableInfo } from './catalog.ts';

export interface Estimate {
  /** Rows produced each time the operator runs. */
  rows: number;
  /** Pages this operator reads itself, not counting its inputs, each time it runs. */
  pages: number;
  /** Cost before the first row, inputs included. One unit is one page read. */
  startup: number;
  /** Cost of producing every row, inputs included. */
  total: number;
}

export interface Alternative {
  label: string;
  cost: number;
  chosen: boolean;
}

export interface IndexBound {
  e: Bound;
  inclusive: boolean;
}

interface PlanCommon {
  est: Estimate;
  /** What else the planner costed for the same job, cheapest first. */
  alternatives?: Alternative[];
}

export interface ScanCommon {
  table: TableInfo;
  alias: string;
  /** First register of the table's columns. */
  base: number;
  /** Which columns the query uses; the rest are never decoded. */
  needed: boolean[];
  filter: Bound[];
  /** Register that receives the row id, for UPDATE and DELETE. */
  rowidReg: number | null;
}

/** Physical plans. Each variant maps one to one onto an executor operator. */
export type Plan = PlanCommon &
  (
    | { k: 'values' }
    | ({ k: 'tableScan' } & ScanCommon)
    | ({
        k: 'indexScan';
        /** Null means the table's own tree, searched by its INTEGER PRIMARY KEY. */
        index: IndexInfo | null;
        equal: Bound[];
        low: IndexBound | null;
        high: IndexBound | null;
        reverse: boolean;
        /** Every needed column is in the index key, so the table is never visited. */
        covering: boolean;
      } & ScanCommon)
    | { k: 'materialize'; input: Plan; regs: RegRange[] }
    | { k: 'nestedLoop'; left: Plan; right: Plan; join: 'inner' | 'left'; on: Bound[]; rightRegs: RegRange[]; indexed: boolean }
    | {
        k: 'hashJoin';
        build: Plan;
        probe: Plan;
        join: 'inner' | 'left';
        buildKeys: Bound[];
        probeKeys: Bound[];
        residual: Bound[];
        buildRegs: RegRange[];
      }
    | { k: 'filter'; input: Plan; conditions: Bound[] }
    | { k: 'aggregate'; input: Plan; groups: Array<{ e: Bound; reg: number }>; aggregates: AggregateSpec[] }
    | { k: 'project'; input: Plan; outputs: Array<{ e: Bound; reg: number }> }
    | { k: 'distinct'; input: Plan; regs: number[] }
    | { k: 'sort'; input: Plan; keys: Array<{ reg: number; desc: boolean; label: string }>; regs: number[]; limit: number | null }
    | { k: 'limit'; input: Plan; limit: number; offset: number }
  );

export interface RegRange {
  start: number;
  count: number;
}

export interface AggregateSpec {
  fn: AggregateName;
  arg: Bound | null;
  distinct: boolean;
  reg: number;
}

export function inputs(plan: Plan): Plan[] {
  switch (plan.k) {
    case 'values':
    case 'tableScan':
    case 'indexScan':
      return [];
    case 'nestedLoop':
      return [plan.left, plan.right];
    case 'hashJoin':
      return [plan.probe, plan.build];
    default:
      return [plan.input];
  }
}
