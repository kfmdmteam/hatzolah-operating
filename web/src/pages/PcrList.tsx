import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api, mut, useQ } from '../api.ts';
import { Table, Err, Loading, Status, fmtDateTime, isReviewer, useAction, useAuth } from '../ui.tsx';

export function PcrList() {
  const { me } = useAuth();
  const nav = useNavigate();
  const [scope, setScope] = useState<'mine' | 'review' | 'all'>(isReviewer(me) ? 'review' : 'mine');
  const { data, error } = useQ(api.pcr.list, { scope });
  const act = useAction();
  return (
    <div className="stack">
      <div className="bar">
        <h1>Patient care reports</h1>
        <div className="tabs" aria-label="View options">
          {isReviewer(me) && <button aria-pressed={scope === 'review'} className={scope === 'review' ? 'on' : ''} onClick={() => setScope('review')}>Awaiting review</button>}
          <button aria-pressed={scope === 'mine'} className={scope === 'mine' ? 'on' : ''} onClick={() => setScope('mine')}>My reports</button>
          {isReviewer(me) && <button aria-pressed={scope === 'all'} className={scope === 'all' ? 'on' : ''} onClick={() => setScope('all')}>All</button>}
        </div>
      </div>
      <Err msg={error || act.error} />
      {!data ? !error && <Loading /> : (
        <>
          {data.missing.length > 0 && (
            <section className="card warn">
              <h2>Calls still needing a report</h2>
              <ul className="plain">
                {data.missing.map((c: any) => (
                  <li key={c.id}>
                    <Link to={`/calls/${c.id}`}>#{c.call_number}</Link> · {c.nature} · {fmtDateTime(c.created_at)}{' '}
                    <button className="small" disabled={act.busy} onClick={() => act.run(async () => nav(`/pcrs/${(await mut(api.pcr.create, { call_id: c.id })).id}`))}>Start report</button>
                  </li>
                ))}
              </ul>
            </section>
          )}
          <div className="tablewrap">
            <Table>
              <thead><tr><th>Call #</th><th>Call time</th><th>Nature</th><th>Author</th><th>Status</th><th>Outcome</th><th>Updated</th></tr></thead>
              <tbody>
                {data.pcrs.map((p: any) => (
                  <tr key={p.id}>
                    <td><Link to={`/pcrs/${p.id}`}>{p.call_number}</Link></td>
                    <td>{fmtDateTime(p.call_at)}</td><td>{p.nature}</td><td>{p.author_unit} {p.author_name}</td>
                    <td><Status s={p.status} /></td><td>{p.outcome ?? '—'}</td><td>{fmtDateTime(p.updated_at)}</td>
                  </tr>
                ))}
                {!data.pcrs.length && <tr><td colSpan={7} className="muted">{scope === 'review' ? 'Nothing is waiting for review.' : 'No reports yet.'}</td></tr>}
              </tbody>
            </Table>
          </div>
        </>
      )}
    </div>
  );
}
