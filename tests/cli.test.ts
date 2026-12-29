// Copyright (c) 2026 Abhishek Tripathi. MIT License.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

const main = fileURLToPath(new URL('../src/cli/main.ts', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'pagewise-cli-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const cli = (input: string, ...args: string[]) => spawnSync(process.execPath, [main, ...args], { input, encoding: 'utf8' });

describe('command line', () => {
  it('keeps data in a file between runs', () => {
    const file = join(dir, 'a.db');
    const first = cli("CREATE TABLE t (a INTEGER,\n  b TEXT);\nINSERT INTO t VALUES (1, 'semi;\ncolon');\n", file);
    expect(first.stderr).toBe('');
    expect(first.status).toBe(0);
    const second = cli('.tables\nSELECT a, b FROM t;\n.check\n', file);
    expect(second.stdout).toContain('t  1 rows, 1 pages');
    expect(second.stdout).toContain('semi; colon');
    expect(second.stdout).toContain('1 row, 1 page read');
    expect(second.stdout).toContain('Everything is consistent.');
  });

  it('points at errors and exits with a failure code when input is piped', () => {
    const r = cli('SELECT 1 +;\nSELECT 2 AS two;\n');
    expect(r.stderr).toContain('line 1, column 11');
    expect(r.stderr).toContain('  SELECT 1 +;\n            ^');
    expect(r.stdout).toContain('two');
    expect(r.status).toBe(1);
  });

  it('loads the sample and shows plans', () => {
    const r = cli('.plan on\nSELECT title FROM books WHERE id = 5;\n', '--sample');
    expect(r.stdout).toContain('Key search on books');
    expect(r.status).toBe(0);
  });
});
