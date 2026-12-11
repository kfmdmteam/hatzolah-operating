import { useState } from 'react';
import { Link } from 'react-router-dom';
import { NATURES } from '../../../shared.ts';
import { get } from '../api.ts';
import { Err, Field, Loading, Priority, Status, daysAgo, fmtDateTime, isStaff, today, useAuth, useLoad } from '../ui.tsx';

export function History() {
  const { me } = useAuth();
  const [f, setF] = useState({ from: daysAgo(30), to: today(), nature: '', number: '' });
  const [page, setPage] = useState(0);
  const qs = new URLSearchParams(Object.entries({ ...f, offset: String(page * 50) }).filter(([, v]) => v)).toString();
  const { data, error } = useLoad(() => get(`/api/calls?${qs}`), [qs]);
  const set = (k: string) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => { setPage(0); setF({ ...f, [k]: e.target.value }); };
  return (
    <div className="stack">
      <h1>{isStaff(me) ? 'Call history' : 'My calls'}</h1>
      <div className="filters">
        <Field label="From"><input type="date" value={f.from} onChange={set('from')} /></Field>
        <Field label="To"><input type="date" value={f.to} onChange={set('to')} /></Field>
        <Field label="Nature">
          <select value={f.nature} onChange={set('nature')}><option value="">All</option>{NATURES.map((n) => <option key={n}>{n}</option>)}</select>
        </Field>
        <Field label="Call #"><input value={f.number} onChange={set('number')} placeholder="26-000123" /></Field>
      </div>
      <Err msg={error} />
      {!data ? !error && <Loading /> : (
        <>
          <div className="tablewrap">
            <table>
              <thead><tr><th>Call #</th><th>Received</th><th>P</th><th>Nature</th><th>Address</th><th>Units</th><th>Status</th><th>Disposition</th></tr></thead>
              <tbody>
                {data.calls.map((c: any) => (
                  <tr key={c.id}>
                    <td><Link to={`/calls/${c.id}`}>{c.call_number}</Link></td>
                    <td>{fmtDateTime(c.created_at)}</td>
                    <td><Priority p={c.priority} /></td>
                    <td>{c.nature}</td>
                    <td>{c.details ? `${c.details.address}${c.details.apt ? ` · ${c.details.apt}` : ''}` : '—'}</td>
                    <td>{c.responders.map((r: any) => r.unit_number).join(', ') || '—'}</td>
                    <td><Status s={c.status} /></td>
                    <td>{c.disposition ?? '—'}</td>
                  </tr>
                ))}
                {!data.calls.length && <tr><td colSpan={8} className="muted">No calls match these filters.</td></tr>}
              </tbody>
            </table>
          </div>
          <div className="actions">
            <button disabled={page === 0} onClick={() => setPage(page - 1)}>← Newer</button>
            <button disabled={!data.more} onClick={() => setPage(page + 1)}>Older →</button>
          </div>
        </>
      )}
    </div>
  );
}
