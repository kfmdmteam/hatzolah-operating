import { useState } from 'react';
import { CREDENTIAL_KINDS } from '../../../shared.ts';
import { api, mut, useQ } from '../api.ts';
import { Table, Err, Field, fmtDate, has, today, useAction, useAuth } from '../ui.tsx';
import { Classes, MyCme, Oversight } from './Cme.tsx';

export function Credentials({ memberId, manage }: { memberId: string; manage: boolean }) {
  const { data, error } = useQ(api.ops.credentials, { member_id: memberId as any });
  const blank = { kind: '', number: '', issued_on: '', expires_on: '', notes: '' };
  const [f, setF] = useState(blank);
  const act = useAction();
  const set = (k: string) => (e: any) => setF({ ...f, [k]: e.target.value });
  return (
    <div className="stack">
      <Err msg={error || act.error} />
      <div className="tablewrap">
        <Table>
          <thead><tr><th>Certificate</th><th>Number</th><th>Issued</th><th>Expires</th><th>Notes</th><th /></tr></thead>
          <tbody>
            {data?.credentials.map((c: any) => (
              <tr key={c.id}><td><b>{c.kind}</b></td><td>{c.number || '—'}</td><td>{fmtDate(c.issued_on)}</td>
                <td className={c.expires_on && c.expires_on < today() ? 'errtext' : ''}>{fmtDate(c.expires_on)}{c.expires_on && c.expires_on < today() && ' (expired)'}</td><td>{c.notes}</td>
                <td>{manage && <button className="small" disabled={act.busy} onClick={() => { if (confirm(`Remove ${c.kind}?`)) act.run(async () => { await mut(api.ops.removeCredential, { id: c.id }); }); }}>Remove</button>}</td></tr>
            ))}
            {data && !data.credentials.length && <tr><td colSpan={6} className="muted">No certificates on file.</td></tr>}
          </tbody>
        </Table>
      </div>
      {manage && (
        <form className="filters" onSubmit={(e) => { e.preventDefault(); act.run(async () => { await mut(api.ops.addCredential, { member_id: memberId as any, ...f, issued_on: f.issued_on || undefined, expires_on: f.expires_on || undefined }); setF(blank); }); }}>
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
  const overseer = has(me, 'admin', 'supervisor', 'board'), manager = has(me, 'admin', 'supervisor'), responder = has(me, 'member');
  const tabs = [responder && 'mine', 'classes', overseer && 'oversight'].filter(Boolean) as string[];
  const [tab, setTab] = useState(overseer && !responder ? 'oversight' : tabs[0]);
  const [open, setOpen] = useState<string>(); // a member opened from the roster
  const label: Record<string, string> = { mine: 'My CME', classes: 'Classes', oversight: 'Roster & review' };
  return (
    <div className="stack">
      <div className="bar">
        <div><p className="eyebrow">Training</p><h1>CME &amp; certificates</h1></div>
        <div className="tabs" aria-label="Training views">
          {tabs.map((t) => <button key={t} aria-pressed={tab === t && !open} className={tab === t && !open ? 'on' : ''} onClick={() => { setOpen(undefined); setTab(t); }}>{label[t]}</button>)}
        </div>
      </div>
      {open ? (
        <>
          <div className="actions left"><button onClick={() => setOpen(undefined)}>← Back to roster</button></div>
          <MyCme memberId={open} manage={manager} />
          <section className="card"><h2>Certificates</h2><Credentials memberId={open} manage={manager} /></section>
        </>
      ) : tab === 'mine' ? (
        <>
          <MyCme manage={manager} />
          <section className="card"><h2>My certificates</h2><Credentials memberId={me.id} manage={manager} /></section>
        </>
      ) : tab === 'classes' ? <Classes /> : <Oversight onOpen={setOpen} />}
    </div>
  );
}
