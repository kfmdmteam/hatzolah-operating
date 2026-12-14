import { useState } from 'react';
import { Link } from 'react-router-dom';
import { NATURES } from '../../../shared.ts';
import { api, useQ } from '../api.ts';
import { Table, Err, Field, Loading, Priority, Status, daysAgo, fmtDateTime, isStaff, today, useAuth } from '../ui.tsx';

export function History() {
  const { me } = useAuth();
  const [f, setF] = useState({ from: daysAgo(30), to: today(), nature: '', number: '' });
  const [pages, setPages] = useState<number[]>([]); // "before" cursors, newest first
  const { data, error } = useQ(api.calls.history, { from: f.from || undefined, to: f.to || undefined, nature: f.nature || undefined, number: f.number || undefined, before: pages.at(-1) });
  const set = (k: string) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => { setPages([]); setF({ ...f, [k]: e.target.value }); };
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
      <p className="muted small">Addresses are not shown in lists. Open a call to see its details; each time a call is opened it is recorded.</p>
      <Err msg={error} />
      {!data ? !error && <Loading /> : (
        <>
          <div className="tablewrap">
            <Table>
              <thead><tr><th>Call #</th><th>Received</th><th>P</th><th>Nature</th><th>Zone</th><th>Units</th><th>Status</th><th>Disposition</th></tr></thead>
              <tbody>
                {data.calls.map((c: any) => (
                  <tr key={c.id}>
                    <td><Link to={`/calls/${c.id}`}>{c.call_number}</Link></td>
                    <td>{fmtDateTime(c.created_at)}</td>
                    <td><Priority p={c.priority} /></td>
                    <td>{c.nature}</td>
                    <td>{c.zone || '—'}</td>
                    <td>{c.responders.map((r: any) => r.unit_number).join(', ') || '—'}</td>
                    <td><Status s={c.status} /></td>
                    <td>{c.disposition ?? '—'}</td>
                  </tr>
                ))}
                {!data.calls.length && <tr><td colSpan={8} className="muted">No calls match these filters.</td></tr>}
              </tbody>
            </Table>
          </div>
          <div className="actions">
            <button disabled={!pages.length} onClick={() => setPages(pages.slice(0, -1))}>← Newer</button>
            <button disabled={!data.more || !data.calls.length} onClick={() => setPages([...pages, data.calls.at(-1)!.created_at])}>Older →</button>
          </div>
        </>
      )}
    </div>
  );
}
