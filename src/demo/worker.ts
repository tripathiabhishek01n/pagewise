// Copyright (c) 2026 Abhishek Tripathi. MIT License.
import { Database, SqlError, parse } from '../engine/index.ts';
import type { PlanReport, QueryResult } from '../engine/index.ts';
import { seedBookshop } from '../sample/bookshop.ts';
import { OpfsFile } from './opfs-file.ts';
import { AFTER_STOP, ROW_LIMIT } from './protocol.ts';
import type { QueryError, QueryView, Request, Response, StorageMode } from './protocol.ts';

/** The database lives here, off the main thread. Requests are handled strictly one after another. */
const FILE = 'pagewise-bookshop-1.db';

let db: Database | null = null;
let storage: StorageMode = 'memory';

async function open(): Promise<Database> {
  // A stopped worker can hold its file locks for a couple of seconds. Another tab holds them for as long as it is open.
  const patience = self.name === AFTER_STOP ? 5000 : 300;
  try {
    const main = await OpfsFile.open(FILE, patience);
    try {
      const wal = await OpfsFile.open(`${FILE}-wal`, patience);
      try {
        db = new Database({ files: { db: main, wal } });
      } catch {
        // A damaged sample database is not worth keeping: start again with empty files.
        main.truncate(0);
        wal.truncate(0);
        db = new Database({ files: { db: main, wal } });
      }
    } catch (e) {
      main.close();
      throw e;
    }
    storage = 'browser';
  } catch {
    // Private windows, older browsers, or a second tab that holds the file.
    db = new Database();
    storage = 'memory';
  }
  if (db.schema().length === 0) seedBookshop(db);
  return db;
}

function reset(target: Database): void {
  if (target.inTransaction) target.exec('ROLLBACK');
  for (const t of target.schema()) target.exec(`DROP TABLE "${t.name.replaceAll('"', '""')}"`);
  seedBookshop(target);
}

function view(target: Database, result: QueryResult): QueryView {
  const touched = new Set<number>();
  const collect = (p: PlanReport): void => {
    for (const [id] of p.touched) touched.add(id);
    p.children.forEach(collect);
  };
  if (result.plan) collect(result.plan);
  const names = touched.size ? target.schema().flatMap((t) => [t.name, ...t.indexes.map((i) => i.name)]) : [];
  const trees = names.flatMap((name) => {
    const tree = target.tree(name);
    return tree?.nodes.some((n) => touched.has(n.id)) ? [tree] : [];
  });
  return { ...result, rows: result.rows.slice(0, ROW_LIMIT), totalRows: result.rows.length, trees };
}

function describeError(e: unknown): QueryError {
  if (e instanceof SqlError) return { message: e.message, excerpt: e.excerpt, span: e.span };
  return { message: e instanceof Error ? e.message : String(e), excerpt: null, span: null };
}

async function handle(request: Request): Promise<Response> {
  const target = db ?? (await open());
  const results: QueryView[] = [];
  let error: QueryError | null = null;
  try {
    if (request.type === 'run') {
      for (const statement of parse(request.sql)) results.push(view(target, target.run(statement, request.sql)));
    } else if (request.type === 'compare') {
      const run = (): QueryView => view(target, target.exec(request.sql)[0]);
      target.exec(request.dropIndex);
      results.push(run());
      target.exec(request.createIndex);
      results.push(run());
    } else if (request.type === 'reset') {
      reset(target);
    }
  } catch (e) {
    error = describeError(e);
  }
  const state = { storage, schema: target.schema(), inTransaction: target.inTransaction, recovered: target.recovery.commits };
  return { results, error, state };
}

let queue: Promise<void> = Promise.resolve();
self.addEventListener('message', (event: MessageEvent<Request>) => {
  queue = queue.then(async () => {
    self.postMessage(await handle(event.data));
  });
});
