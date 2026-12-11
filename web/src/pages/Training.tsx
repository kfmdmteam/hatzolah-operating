import { useState } from 'react';
import { CME_CATEGORIES, CREDENTIAL_KINDS } from '../../../shared.ts';
import { api, get, post } from '../api.ts';
import { Err, Field, Loading, fmtDate, has, today, useAction, useAuth, useLoad } from '../ui.tsx';

export function Credentials({ memberId, manage }: { memberId: string; manage: boolean }) {
  const { data, error, reload } = useLoad(() => get(`/api/members/${memberId}/credentials`), [memberId]);
  const blank = { kind: '', number: '', issued_on: '', expires_on: '', notes: '' };
  const [f, setF] = useState(blank);
  const act = useAction();
  const set = (k: string) => (e: any) => setF({ ...f, [k]: e.target.value });
  return (
    <div className="stack">
      <Err msg={error || act.error} />
      <div className="tablewrap">
        <table>
          <thead><tr><th>Certificate</th><th>Number</th><th>Issued</th><th>Expires</th><th>Notes</th><th /></tr></thead>
          <tbody>
            {data?.credentials.map((c: any) => (
              <tr key={c.id}><td><b>{c.kind}</b></td><td>{c.number || '—'}</td><td>{fmtDate(c.issued_on)}</td>
                <td className={c.expires_on && c.expires_on < today() ? 'errtext' : ''}>{fmtDate(c.expires_on)}{c.expires_on && c.expires_on < today() && ' (expired)'}</td><td>{c.notes}</td>
                <td>{manage && <button className="small" disabled={act.busy} onClick={() => { if (confirm(`Remove ${c.kind}?`)) act.run(async () => { await api('DELETE', `/api/credentials/${c.id}`); await reload(); }); }}>Remove</button>}</td></tr>
            ))}
            {data && !data.credentials.length && <tr><td colSpan={6} className="muted">No certificates on file.</td></tr>}
          </tbody>
        </table>
      </div>
      {manage && (
        <form className="filters" onSubmit={(e) => { e.preventDefault(); act.run(async () => { await post(`/api/members/${memberId}/credentials`, { ...f, issued_on: f.issued_on || null, expires_on: f.expires_on || null }); setF(blank); await reload(); }); }}>
          <Field label="Certificate"><select value={f.kind} onChange={set('kind')} required><option value="">Choose…</option>{CREDENTIAL_KINDS.map((k) => <option key={k}>{k}</option>)}</select></Field>
          <Field label="Number"><input value={f.number} onChange={set('number')} /></Field>
          <Field label="Issued"><input type="date" value={f.issued_on} onChange={set('issued_on')} /></Field>
          <Field label="Expires"><input type="date" value={f.expires_on} onChange={set('expires_on')} /></Field>
          <button disabled={act.busy}>Add certificate</button>
        </form>
      )}
    </div>
  );
}

export function Training() {
  const { me } = useAuth();
  const overseer = has(me, 'admin', 'supervisor', 'board');
  const manager = has(me, 'admin', 'supervisor');
  const [from, setFrom] = useState(`${new Date().getFullYear() - 2}-01-01`);
  const [who, setWho] = useState('');
  const { data, error, reload } = useLoad(() => get(`/api/cme?from=${from}${overseer && who ? `&member_id=${who}` : ''}`), [from, who]);
  const blank = { completed_on: today(), topic: '', category: 'General', hours: '', provider: '' };
  const [f, setF] = useState(blank);
  const act = useAction();
  const set = (k: string) => (e: any) => setF({ ...f, [k]: e.target.value });
  const target = overseer ? who || (has(me, 'member') ? me.id : '') : me.id;
  const add = (e: React.FormEvent) => {
    e.preventDefault();
    act.run(async () => { await post('/api/cme', { ...f, hours: Number(f.hours), member_id: manager && who ? who : undefined }); setF(blank); await reload(); });
  };
  const mine = data?.records.filter((r: any) => !overseer || !who || r.member_id === who) ?? [];
  const sum = mine.reduce((a: number, r: any) => a + Number(r.hours), 0);
  return (
    <div className="stack">
      <h1>Training &amp; certificates</h1>
      <Err msg={error || act.error} />
      <div className="filters">
        <Field label="Count hours since"><input type="date" value={from} onChange={(e) => e.target.value && setFrom(e.target.value)} /></Field>
        {overseer && data && (
          <Field label="Member"><select value={who} onChange={(e) => setWho(e.target.value)}><option value="">Everyone</option>{data.totals.map((t: any) => <option key={t.id} value={t.id}>{t.unit_number} {t.name}</option>)}</select></Field>
        )}
      </div>
      {!data ? !error && <Loading /> : (
        <>
          {overseer && !who && (
            <section className="card">
              <h2>CME hours by member</h2>
              <div className="tablewrap">
                <table>
                  <thead><tr><th>Unit</th><th>Name</th><th>Level</th><th>Certification expires</th><th className="num">Hours logged</th><th className="num">Verified</th></tr></thead>
                  <tbody>{data.totals.map((t: any) => <tr key={t.id}><td><b>{t.unit_number}</b></td><td>{t.name}</td><td>{t.cert_level}</td><td>{fmtDate(t.cert_expires)}</td><td className="num">{t.hours}</td><td className="num">{t.verified}</td></tr>)}</tbody>
                </table>
              </div>
            </section>
          )}
          {target && <section className="card"><h2>Certificates{overseer && who ? '' : ' (mine)'}</h2><Credentials memberId={target} manage={manager} /></section>}
          <section className="card stack">
            <h2>CME record <span className="muted small">{sum} hours since {fmtDate(from)}</span></h2>
            <div className="tablewrap">
              <table>
                <thead><tr>{overseer && <th>Unit</th>}<th>Date</th><th>Topic</th><th>Category</th><th>Provider</th><th className="num">Hours</th><th>Verified</th><th /></tr></thead>
                <tbody>
                  {mine.map((r: any) => (
                    <tr key={r.id}>{overseer && <td><b>{r.unit_number}</b></td>}<td>{fmtDate(r.completed_on)}</td><td>{r.topic}</td><td>{r.category}</td><td>{r.provider || '—'}</td><td className="num">{Number(r.hours)}</td>
                      <td>{r.verifier ? `by ${r.verifier}` : <span className="muted">Not yet</span>}</td>
                      <td>
                        {manager && !r.verifier && r.member_id !== me.id && <button className="small" disabled={act.busy} onClick={() => act.run(async () => { await post(`/api/cme/${r.id}/verify`); await reload(); })}>Verify</button>}
                        {(manager || (r.member_id === me.id && !r.verifier)) && <button className="small ghost" disabled={act.busy} onClick={() => { if (confirm('Remove this entry?')) act.run(async () => { await api('DELETE', `/api/cme/${r.id}`); await reload(); }); }}>Remove</button>}
                      </td></tr>
                  ))}
                  {!mine.length && <tr><td colSpan={8} className="muted">No CME recorded in this period.</td></tr>}
                </tbody>
              </table>
            </div>
            {(has(me, 'member') || (manager && who)) && (
              <form className="filters" onSubmit={add}>
                <Field label="Date completed"><input type="date" value={f.completed_on} max={today()} onChange={set('completed_on')} required /></Field>
                <Field label="Topic"><input value={f.topic} onChange={set('topic')} required /></Field>
                <Field label="Category"><select value={f.category} onChange={set('category')}>{CME_CATEGORIES.map((c) => <option key={c}>{c}</option>)}</select></Field>
                <Field label="Hours"><input type="number" min={0.25} step={0.25} max={100} value={f.hours} onChange={set('hours')} required /></Field>
                <Field label="Provider / instructor"><input value={f.provider} onChange={set('provider')} /></Field>
                <button className="primary" disabled={act.busy}>{manager && who && who !== me.id ? 'Add for this member' : 'Log my hours'}</button>
              </form>
            )}
          </section>
        </>
      )}
    </div>
  );
}
