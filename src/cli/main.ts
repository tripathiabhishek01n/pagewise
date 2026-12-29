// Copyright (c) 2026 Abhishek Tripathi. MIT License.
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { Database, SqlError, formatValue, parse, planText } from '../engine/index.ts';
import type { QueryResult } from '../engine/index.ts';
import { openDatabase } from '../node/node-file.ts';
import { seedBookshop } from '../sample/bookshop.ts';

const HELP = `End a statement with ; to run it. Commands:
  .tables          tables with row and page counts
  .schema [table]  the statements that created the schema
  .tree NAME       page structure of a table or index
  .plan on|off     show the plan and pages read after every query
  .sample          load the sample bookshop
  .check           verify every page, tree and index
  .help            this text
  .exit            save and leave`;

const args = process.argv.slice(2);
const flags = args.filter((a) => a.startsWith('-'));
const [path, ...extra] = args.filter((a) => !a.startsWith('-'));
if (flags.some((f) => f !== '--sample') || extra.length > 0) {
  console.log('Usage: npm start -- [file.db] [--sample]\n\nWithout a file the database lives in memory.');
  process.exit(flags.some((f) => f === '--help' || f === '-h') ? 0 : 2);
}

const interactive = process.stdin.isTTY === true;
const say = (text: string): void => console.log(text);
let failed = false;
let showPlan = false;

const db = open();
if (flags.includes('--sample')) loadSample();

const input = createInterface({ input: process.stdin, output: interactive ? process.stdout : undefined, terminal: interactive });
let buffer = '';
prompt();
for await (const line of input) {
  if (buffer === '' && line.trim().startsWith('.')) {
    if (!command(line.trim())) break;
  } else if (buffer !== '' || line.trim() !== '') {
    buffer += `${line}\n`;
    if (isComplete(buffer)) {
      run(buffer);
      buffer = '';
    }
  }
  prompt();
}
if (buffer.trim()) run(buffer);
input.close();
db.close();
process.exitCode = failed && !interactive ? 1 : 0;

function open(): Database {
  if (!path) {
    if (interactive) say('Pagewise, in memory. Pass a file name to keep your data. Type .help for commands.');
    return new Database();
  }
  try {
    const isNew = !existsSync(path);
    const opened = openDatabase(path);
    const { commits } = opened.recovery;
    if (commits > 0) say(`Recovered ${commits} transaction${commits === 1 ? '' : 's'} from the log.`);
    if (interactive) say(`Pagewise, ${isNew ? 'new file' : 'opened'} ${path}. Type .help for commands.`);
    return opened;
  } catch (e) {
    console.error(`Cannot open ${path}: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
}

function prompt(): void {
  if (!interactive) return;
  input.setPrompt(buffer ? '      ... ' : db.inTransaction ? 'pagewise* ' : 'pagewise> ');
  input.prompt();
}

/** A statement is complete when the text ends with a semicolon that is not inside a string or comment. */
function isComplete(text: string): boolean {
  if (!text.trimEnd().endsWith(';')) return false;
  try {
    parse(text);
    return true;
  } catch (e) {
    return !(e instanceof SqlError && e.reason.includes('never closed'));
  }
}

function run(sql: string): void {
  try {
    for (const statement of parse(sql)) print(db.run(statement, sql));
  } catch (e) {
    failed = true;
    if (!(e instanceof Error)) throw e;
    console.error(`Error: ${e.message}`);
    if (e instanceof SqlError && e.excerpt) console.error(e.excerpt.replace(/^/gm, '  '));
  }
}

function print(r: QueryResult): void {
  if (r.columns.length === 0) {
    say(r.message);
  } else if (r.kind === 'explain') {
    for (const [line] of r.rows) say(String(line));
  } else {
    say(grid(r));
    say(`${r.rows.length} row${r.rows.length === 1 ? '' : 's'}, ${r.io.fetches} page read${r.io.fetches === 1 ? '' : 's'}, ${(r.planMs + r.runMs).toFixed(1)} ms`);
  }
  if (showPlan && r.plan && r.kind !== 'explain') say(planText(r.plan).join('\n'));
}

function grid(r: QueryResult): string {
  const LIMIT = 200;
  const clean = (s: string): string => {
    const flat = s.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ');
    return flat.length > 60 ? `${flat.slice(0, 57)}...` : flat;
  };
  const cells = r.rows.slice(0, LIMIT).map((row) => row.map((v, i) => clean(formatValue(v, r.columns[i].type))));
  const widths = r.columns.map((c, i) => Math.max(clean(c.name).length, ...cells.map((row) => row[i].length)));
  const line = (row: string[]): string =>
    row.map((s, i) => (r.columns[i].type === 'TEXT' ? s.padEnd(widths[i]) : s.padStart(widths[i]))).join('  ').trimEnd();
  const out = [line(r.columns.map((c) => clean(c.name))), widths.map((w) => '-'.repeat(w)).join('  '), ...cells.map(line)];
  if (r.rows.length > LIMIT) out.push(`... ${r.rows.length - LIMIT} more`);
  return out.join('\n');
}

function loadSample(): void {
  if (db.schema().length > 0) {
    failed = true;
    console.error('The sample needs an empty database.');
    return;
  }
  seedBookshop(db);
  say('Loaded the sample bookshop: authors, books, customers and orders (generated data).');
}

/** Returns false to leave. */
function command(line: string): boolean {
  const [name, argument] = line.split(/\s+/);
  switch (name) {
    case '.exit':
    case '.quit':
      return false;
    case '.help':
      say(HELP);
      return true;
    case '.tables':
      for (const t of db.schema()) say(`${t.name}  ${t.rows} rows, ${t.pages} pages${t.indexes.length ? `; indexes ${t.indexes.map((i) => i.name).join(', ')}` : ''}`);
      return true;
    case '.schema':
      for (const t of db.schema()) if (!argument || t.name.toLowerCase() === argument.toLowerCase()) say(`${t.sql};`);
      return true;
    case '.plan':
      showPlan = argument !== 'off';
      say(`Plans are ${showPlan ? 'on' : 'off'}.`);
      return true;
    case '.sample':
      loadSample();
      return true;
    case '.check':
      try {
        db.verify();
        say('Everything is consistent.');
      } catch (e) {
        failed = true;
        console.error(e instanceof Error ? e.message : String(e));
      }
      return true;
    case '.tree': {
      const tree = argument ? db.tree(argument) : null;
      if (!tree) {
        say(argument ? `There is no table or index named ${argument}.` : 'Usage: .tree NAME');
        return true;
      }
      say(`${tree.kind} ${tree.name}: ${tree.entries} entries, ${tree.leafPages} leaf pages, height ${tree.height}`);
      for (const n of tree.nodes.slice(0, 40)) {
        say(`${'  '.repeat(tree.height - 1 - n.level)}page ${n.id}: ${n.keys} keys, ${Math.round(n.fill * 100)}% full, from ${n.first.join(', ')}`);
      }
      if (tree.nodes.length > 40) say(`... ${tree.nodes.length - 40} more pages`);
      return true;
    }
    default:
      failed = true;
      say(`Unknown command ${name}. Type .help for the list.`);
      return true;
  }
}
