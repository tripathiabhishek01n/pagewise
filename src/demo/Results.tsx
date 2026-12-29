// Copyright (c) 2026 Abhishek Tripathi. MIT License.
import { formatValue } from '../engine/index.ts';
import { count, plural } from './format.ts';
import type { QueryView } from './protocol.ts';

export function Results({ result }: { result: QueryView }) {
  if (result.columns.length === 0) return <p className="message">{result.message}.</p>;
  if (result.kind === 'explain') return <pre className="explain">{result.rows.map(([line]) => line).join('\n')}</pre>;
  return (
    <>
      <div className="grid" tabIndex={0} role="region" aria-label="Result rows">
        <table>
          <thead>
            <tr>
              {result.columns.map((c, i) => (
                <th key={i} scope="col" className={c.type === 'TEXT' ? undefined : 'num'}>
                  {c.name}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {result.rows.map((row, r) => (
              <tr key={r}>
                {row.map((v, i) => {
                  const { type } = result.columns[i];
                  const text = formatValue(v, type);
                  return (
                    <td key={i} className={v === null ? 'null' : type === 'TEXT' ? undefined : 'num'}>
                      {text.length > 200 ? `${text.slice(0, 200)}...` : text}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="count">
        {result.totalRows > result.rows.length
          ? `Showing the first ${count(result.rows.length)} of ${count(result.totalRows)} rows`
          : plural(result.totalRows, 'row')}
      </p>
    </>
  );
}
