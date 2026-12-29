// Copyright (c) 2026 Abhishek Tripathi. MIT License.
import type { Expr, Select } from './ast.ts';
import { bind, condition, conjuncts, contains, rewrite, Scope, show, signature, tablesOf } from './bind.ts';
import type { Bound } from './bind.ts';
import type { Catalog, TableInfo } from './catalog.ts';
import { compile } from './compile.ts';
import type { AggregateSpec, Plan } from './plan.ts';
import { COST, describeChoice, planJoins } from './planner.ts';
import type { Candidate, OrderKey } from './planner.ts';
import { Selectivity, isConstant } from './selectivity.ts';
import type { ExprType, Value } from './values.ts';

export interface OutputColumn {
  name: string;
  type: ExprType;
}

export interface SelectPlan {
  plan: Plan;
  columns: OutputColumn[];
  /** Register holding each output column. */
  outputs: number[];
  registers: number;
}

/** Binds a SELECT and plans everything from the table scans to the final LIMIT. */
export function planSelect(ast: Select, catalog: Catalog, sql: string, params: readonly Value[]): SelectPlan {
  const scope = new Scope(sql, params);
  for (const ref of ast.from) scope.add(catalog.table(ref.table, sql), ref.alias.name, ref.alias);

  const joins = ast.from.map((ref, t) => {
    if (!ref.on) return { join: ref.join, on: null };
    const on = condition(bind(ref.on, scope, { noAggregates: 'ON' }), scope);
    // An ON clause may only look at tables to its left; a later one is a mistake, not a reordering hint.
    contains(on, (x) => {
      if (x.k === 'reg' && x.table > t) scope.fail(`"${x.name}" is not available yet; ${scope.tables[x.table].alias} is joined later`, x.span);
      return false;
    });
    return { join: ref.join, on };
  });
  const where = ast.where && condition(bind(ast.where, scope, { noAggregates: 'WHERE' }), scope);

  const items = selectItems(ast, scope);
  const aliases = new Map<string, Bound>();
  for (const item of items) if (item.alias && !aliases.has(item.alias.toLowerCase())) aliases.set(item.alias.toLowerCase(), item.e);

  /** `ORDER BY 2` and `GROUP BY 2` refer to output columns by position. */
  const positional = (e: Expr, clause: string): Bound | null => {
    if (e.k !== 'literal' || e.type !== 'INTEGER') return null;
    const item = items[Number(e.value) - 1];
    return item ? item.e : scope.fail(`${clause} position ${e.value} is not in the select list, which has ${items.length} column${items.length === 1 ? '' : 's'}`, e.span);
  };

  let groups = ast.groupBy.map((e) => {
    const bound = positional(e, 'GROUP BY') ?? bind(e, scope, { noAggregates: 'GROUP BY', aliases });
    if (contains(bound, (x) => x.k === 'agg')) scope.fail('An aggregate cannot be used in GROUP BY', e.span);
    return bound;
  });
  let having = ast.having && condition(bind(ast.having, scope, { noAggregates: null, aliases }), scope);
  let orderBy = ast.orderBy.map(({ e, desc }) => {
    // For a bare name an output alias wins over a table column; elsewhere it is the other way round.
    const alias = e.k === 'column' && e.table === null ? aliases.get(e.name.toLowerCase()) : undefined;
    return { e: positional(e, 'ORDER BY') ?? alias ?? bind(e, scope, { noAggregates: null, aliases }), desc, span: e.span };
  });
  let outputs = items.map((i) => i.e);
  const limit = ast.limit && rowCount(ast.limit, 'LIMIT', scope);
  const offset = (ast.offset && rowCount(ast.offset, 'OFFSET', scope)) ?? 0;

  const isAggregate = (e: Bound): boolean => contains(e, (x) => x.k === 'agg');
  const grouped = groups.length > 0 || [...outputs, ...orderBy.map((o) => o.e), ...(having ? [having] : [])].some(isAggregate);
  if (having && !grouped) scope.fail('HAVING needs GROUP BY or an aggregate', ast.having?.span ?? ast.span);

  const needed = new Set<number>();
  const collect = (e: Bound): void => void contains(e, (x) => (x.k === 'reg' && needed.add(x.reg), false));
  for (const e of [...outputs, ...groups, ...orderBy.map((o) => o.e)]) collect(e);
  for (const e of [where, having, ...joins.map((j) => j.on)]) if (e) collect(e);

  const aggregates: AggregateSpec[] = [];
  if (grouped) {
    const groupRegs = new Map<string, Bound>();
    groups = groups.filter((g) => {
      const key = signature(g);
      if (groupRegs.has(key)) return false;
      groupRegs.set(key, { k: 'reg', reg: scope.registers++, name: show(g), table: -1, column: -1, type: g.type, span: g.span });
      return true;
    });
    const aggregateRegs = new Map<string, Bound>();
    const afterGrouping = (e: Bound): Bound =>
      rewrite(e, (x) => {
        const key = signature(x);
        const group = groupRegs.get(key);
        if (group) return group;
        if (x.k === 'agg') {
          let reg = aggregateRegs.get(key);
          if (!reg) {
            reg = { k: 'reg', reg: scope.registers++, name: show(x), table: -1, column: -1, type: x.type, span: x.span };
            aggregateRegs.set(key, reg);
            aggregates.push({ fn: x.fn, arg: x.arg, distinct: x.distinct, reg: scope.registers - 1 });
          }
          return reg;
        }
        if (x.k === 'reg' && x.table >= 0) {
          scope.fail(`"${x.name}" must be in GROUP BY or inside an aggregate, because each result row stands for many of its values`, x.span);
        }
        return null;
      });
    outputs = outputs.map(afterGrouping);
    having = having && afterGrouping(having);
    orderBy = orderBy.map((o) => ({ ...o, e: afterGrouping(o.e) }));
    const regs = [...groupRegs.values()];
    const input = cheapestFor(planFrom(null), null).plan;
    const selectivity = new Selectivity(scope);
    const rows = estimateGroups(groups, input.est.rows, where, selectivity);
    const total = input.est.total + input.est.rows * (COST.hash + aggregates.length * COST.compare);
    let plan: Plan = {
      k: 'aggregate',
      input,
      groups: groups.map((e, i) => ({ e, reg: (regs[i] as Extract<Bound, { k: 'reg' }>).reg })),
      aggregates,
      est: { rows, pages: 0, startup: total, total: total + rows * COST.row },
    };
    if (having) plan = filter(plan, conjuncts(having));
    return complete(plan, false);
  }

  const plainOrder = orderBy.every((o) => o.e.k === 'reg') ? orderBy.map((o): OrderKey => ({ reg: (o.e as Extract<Bound, { k: 'reg' }>).reg, desc: o.desc })) : null;
  const wanted = plainOrder && plainOrder.length > 0 ? plainOrder : null;
  const choice = cheapestFor(planFrom(wanted), wanted);
  return complete(choice.plan, choice.ordered);

  function planFrom(order: OrderKey[] | null): Candidate[] {
    if (ast.from.length > 0) return planJoins({ scope, joins, where, needed, order });
    const values: Plan = { k: 'values', est: { rows: 1, pages: 0, startup: 0, total: COST.row } };
    return [{ plan: where ? filter(values, conjuncts(where)) : values, ordered: false }];
  }

  /** Picks the best candidate for this query as a whole: a sort may be needed, and LIMIT may stop early. */
  function cheapestFor(candidates: Candidate[], order: OrderKey[] | null): Candidate {
    const cost = ({ plan, ordered }: Candidate): number => {
      const { rows, startup, total } = plan.est;
      if (order && !ordered) return total + sortCost(rows);
      if (limit === null || grouped) return total;
      return startup + (total - startup) * Math.min(1, (limit + offset) / Math.max(rows, 1));
    };
    const best = candidates.reduce((a, b) => (cost(b) < cost(a) ? b : a));
    const node = best.plan.k === 'filter' ? best.plan.input : best.plan;
    // If the winner is not the cheapest on its own, show the costs that decided: with the sort and the early stop.
    if (node.alternatives && !node.alternatives[0]?.chosen) {
      node.alternatives = candidates
        .map((c) => ({ label: `${describeChoice(c.plan)}${order && !c.ordered ? ', then sort' : ''}`, cost: cost(c), chosen: c === best }))
        .sort((a, b) => a.cost - b.cost);
    }
    return best;
  }

  /** Adds projection, DISTINCT, sorting and LIMIT on top of the rows. */
  function complete(source: Plan, ordered: boolean): SelectPlan {
    const projected = new Map<string, number>();
    const computed: Array<{ e: Bound; reg: number }> = [];
    const register = (e: Bound): number => {
      const key = signature(e);
      let reg = projected.get(key);
      if (reg === undefined) {
        reg = scope.registers++;
        projected.set(key, reg);
        computed.push({ e, reg });
      }
      return reg;
    };
    const outputRegs = outputs.map(register);
    const visible = new Set(outputRegs);
    const keys = orderBy.map((o) => {
      const reg = register(o.e);
      if (ast.distinct && !visible.has(reg)) scope.fail('With DISTINCT, ORDER BY can only use columns of the select list', o.span);
      return { reg, desc: o.desc, label: show(o.e) };
    });
    let plan: Plan = {
      k: 'project',
      input: source,
      outputs: computed,
      est: { ...source.est, pages: 0, total: source.est.total + source.est.rows * COST.condition * computed.length },
    };
    if (ast.distinct) {
      const rows = grouped ? plan.est.rows : estimateGroups(outputs, plan.est.rows, where, new Selectivity(scope));
      plan = { k: 'distinct', input: plan, regs: [...visible], est: { ...plan.est, rows, total: plan.est.total + plan.est.rows * COST.hash } };
    }
    const constantKeys = orderBy.every((o) => isConstant(o.e));
    const sorting = keys.length > 0 && !ordered && !constantKeys;
    const keep = limit === null ? null : limit + offset;
    if (sorting) {
      const total = plan.est.total + sortCost(plan.est.rows, keep);
      const rows = keep === null ? plan.est.rows : Math.min(plan.est.rows, keep);
      plan = { k: 'sort', input: plan, keys, regs: computed.map((c) => c.reg), limit: keep, est: { rows, pages: 0, startup: total, total } };
    }
    // A top-N sort already stops at LIMIT, so a separate operator is only needed to skip OFFSET rows.
    if ((limit !== null || offset > 0) && !(sorting && offset === 0)) {
      const { rows, startup, total } = plan.est;
      const taken = Math.max(0, Math.min(rows - offset, limit ?? Infinity));
      const share = Math.min(1, (taken + offset) / Math.max(rows, 1));
      plan = { k: 'limit', input: plan, limit: limit ?? Infinity, offset, est: { rows: taken, pages: 0, startup, total: startup + (total - startup) * share } };
    }
    const columns = items.map((item, i) => ({ name: item.name, type: outputs[i].type }));
    return { plan, columns, outputs: outputRegs, registers: scope.registers };
  }
}

/** Plans the row search of UPDATE and DELETE: one table, every column, plus the row id. */
export function planTarget(table: TableInfo, scope: Scope, where: Bound | null): { plan: Plan; rowidReg: number } {
  const rowidReg = scope.registers++;
  const needed = new Set(table.columns.map((_, c) => scope.tables[0].base + c));
  const candidates = planJoins({ scope, joins: [{ join: 'inner', on: null }], where, needed, order: null, rowidReg });
  const { plan } = candidates.reduce((a, b) => (b.plan.est.total < a.plan.est.total ? b : a));
  return { plan, rowidReg };
}

function selectItems(ast: Select, scope: Scope): Array<{ e: Bound; name: string; alias: string | null }> {
  return ast.items.flatMap((item) => {
    if (item.k === 'expr') {
      const e = bind(item.e, scope, { noAggregates: null });
      const plain = item.e.k === 'column' ? item.e.name : item.text.replace(/\s+/g, ' ');
      return [{ e, name: item.alias ?? plain, alias: item.alias }];
    }
    if (scope.tables.length === 0) scope.fail('"*" needs a FROM clause', item.span);
    const wanted = item.table?.toLowerCase();
    const tables = scope.tables.map((t, i) => ({ t, i })).filter(({ t }) => wanted === undefined || t.alias.toLowerCase() === wanted);
    if (tables.length === 0) scope.fail(`"${item.table}" is not a table in this query`, item.span);
    return tables.flatMap(({ t, i }) => t.table.columns.map((c, n) => ({ e: scope.column(i, n, item.span), name: c.name, alias: null })));
  });
}

function rowCount(e: Expr, clause: string, scope: Scope): number {
  const bound = bind(e, scope, { noAggregates: clause });
  if (!isConstant(bound)) scope.fail(`${clause} must be a constant`, e.span);
  const value = compile(bound)([]);
  if (bound.type !== 'INTEGER' || typeof value !== 'number') scope.fail(`${clause} must be an INTEGER`, e.span);
  if (value < 0) scope.fail(`${clause} cannot be negative`, e.span);
  return value;
}

function filter(input: Plan, conditions: Bound[]): Plan {
  const est = { ...input.est, rows: input.est.rows / 3, pages: 0, total: input.est.total + input.est.rows * COST.condition * conditions.length };
  return { k: 'filter', input, conditions, est };
}

function sortCost(rows: number, keep: number | null = null): number {
  const n = Math.max(2, rows);
  return n * Math.log2(Math.max(2, Math.min(n, keep ?? n))) * COST.compare;
}

/**
 * Expected number of distinct combinations among `rows` rows. Columns of one
 * table cannot have more combinations than that table has rows left after its own
 * WHERE conditions, which matters when grouping by both an id and a name.
 */
function estimateGroups(keys: Bound[], rows: number, where: Bound | null, selectivity: Selectivity): number {
  let domain = 1;
  const perTable = new Map<number, number>();
  for (const e of keys) {
    if (isConstant(e)) continue;
    if (e.k === 'reg' && e.table >= 0) perTable.set(e.table, (perTable.get(e.table) ?? 1) * selectivity.distinct(e));
    else domain *= Math.max(1, rows / 10);
  }
  for (const [t, combinations] of perTable) {
    const own = conjuncts(where).filter((c) => tablesOf(c) === 1 << t);
    domain *= Math.max(1, Math.min(combinations, selectivity.rows(t) * selectivity.all(own)));
  }
  return keys.length === 0 ? 1 : Math.min(rows, domain * (1 - Math.exp(-rows / domain)));
}
