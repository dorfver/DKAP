// Long lists are shown 50 rows at a time ("Page 1 of N") inside the table's scroll area (Mitesh 23-Nov):
// the page no longer grows with the data. Used as the body rows of a table.
import { Fragment, useEffect, useState } from 'react';

export const PAGE = 50;
export function PagedRows<T>({ rows, render, size = PAGE }: { rows: T[]; render: (r: T, i: number) => React.ReactNode; size?: number }) {
  const [p, setP] = useState(0);
  const pages = Math.max(1, Math.ceil(rows.length / size));
  useEffect(() => { if (p > pages - 1) setP(0); }, [rows.length, pages, p]);
  const from = p * size;
  return <>
    {rows.slice(from, from + size).map((r, i) => <Fragment key={(r as any)?.id ?? from + i}>{render(r, from + i)}</Fragment>)}
    {rows.length > size && <tr className="pager"><td colSpan={99}>
      <button className="btn ghost sm" disabled={p === 0} onClick={() => setP(0)}>First</button>
      <button className="btn ghost sm" disabled={p === 0} onClick={() => setP(p - 1)}>Previous</button>
      <span className="small">Page {p + 1} of {pages} · rows {from + 1}–{Math.min(from + size, rows.length)} of {rows.length}</span>
      <button className="btn ghost sm" disabled={p >= pages - 1} onClick={() => setP(p + 1)}>Next</button>
      <button className="btn ghost sm" disabled={p >= pages - 1} onClick={() => setP(pages - 1)}>Last</button>
    </td></tr>}
  </>;
}
