// CME screens: a member's standing and log, classes, and the supervisor's roster, review queue and requirements.
import { useState } from 'react';
import { CME_CATEGORIES } from '../../../shared.ts';
import { api, mut, useQ } from '../api.ts';
import { Err, Field, Loading, Modal, Table, fmtDate, fmtDateTime, today, useAction, useAuth } from '../ui.tsx';

const STATUS: Record<string, [string, string]> = {
  complete: ['Complete', 'cme-ok'], in_progress: ['In progress', 'cme-neutral'], due_soon: ['Due soon', 'cme-warn'], overdue: ['Overdue', 'cme-bad'], none: ['No requirement', 'cme-neutral'],
};
export const CmeStatus = ({ s }: { s: string }) => <span className={`chip ${STATUS[s]?.[1] ?? ''}`}>{STATUS[s]?.[0] ?? s}</span>;
const hrs = (n: number) => `${Number(n)} h`;

function Meter({ label, value, pending = 0, of }: { label: string; value: number; pending?: number; of: number }) {
  const pct = (n: number) => (of > 0 ? Math.min(100, (n / of) * 100) : 0);
  return (
    <div className="meter">
      <div className="meter-head"><span>{label}</span><b>{Number(value)} / {Number(of)} h</b></div>
      <div className="meter-track" role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={of} aria-valuenow={Math.min(value, of)}>
        <span className="meter-done" style={{ width: `${pct(value)}%` }} />
        {pending > 0 && <span className="meter-pending" style={{ width: `${Math.min(100 - pct(value), pct(pending))}%` }} />}
      </div>
    </div>
  );
}

export function Standing({ s }: { s: any }) {
  if (s.status === 'none') return <p className="muted">No CME requirement is set for this certification level.</p>;
  return (
    <div className="stack">
      <div className="tiles">
        <div className="tile"><span className="muted">Verified</span><strong>{hrs(s.verified)}</strong><small className="muted">of {hrs(s.required)} required</small></div>
        <div className="tile"><span className="muted">Still needed</span><strong>{hrs(s.remaining)}</strong><small className="muted">{s.pending > 0 ? `${hrs(s.pending)} waiting for review` : 'nothing waiting for review'}</small></div>
        <div className="tile"><span className="muted">Cycle ends</span><strong>{s.cycle_end ? fmtDate(s.cycle_end) : 'No date'}</strong>
          <small className="muted">{s.days_left === null ? 'Add the certification expiry date to set a deadline' : s.days_left < 0 ? `${-s.days_left} days ago` : `${s.days_left} days left`}</small></div>
        <div className="tile"><span className="muted">Status</span><strong><CmeStatus s={s.status} /></strong><small className="muted">Since {fmtDate(s.cycle_start)}</small></div>
      </div>
      <Meter label="Total hours" value={s.verified} pending={s.pending} of={s.required} />
      {s.categories.map((c: any) => <Meter key={c.k} label={c.k} value={c.verified} of={c.required} />)}
    </div>
  );
}

async function uploadProof(file: File): Promise<string> {
  if (file.size > 10 * 1024 * 1024) throw new Error('The certificate must be 10 MB at most');
  const url = await mut(api.cme.uploadUrl);
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': file.type }, body: file });
  if (!res.ok) throw new Error('The certificate could not be uploaded. Nothing was saved - try again.');
  return (await res.json()).storageId;
}

export function MyCme({ memberId, manage }: { memberId?: string; manage: boolean }) {
  const { me } = useAuth();
  const { data, error } = useQ(api.cme.mine, { member_id: memberId as any });
  const blank = { completed_on: today(), topic: '', category: 'General', hours: '', provider: '' };
  const [f, setF] = useState(blank), [file, setFile] = useState<File | null>(null), [fileKey, setFileKey] = useState(0);
  const act = useAction();
  const set = (k: string) => (e: any) => setF({ ...f, [k]: e.target.value });
  if (!data) return error ? <Err msg={error} /> : <Loading />;
  const own = data.member.id === me.id;
  const add = (e: React.FormEvent) => {
    e.preventDefault();
    act.run(async () => {
      const proof = file ? await uploadProof(file) : undefined;
      await mut(api.cme.addRecord, { ...f, hours: Number(f.hours), proof: proof as any, member_id: own ? undefined : (data.member.id as any) });
      setF(blank); setFile(null); setFileKey((k) => k + 1);
    });
  };
  return (
    <div className="stack">
      <section className="card stack">
        <h2>{own ? 'My standing' : `${data.member.unit_number} ${data.member.name}`} <span className="muted small">{data.member.cert_level}</span></h2>
        <Standing s={data.standing} />
      </section>
      {(own || manage) && (
        <section className="card stack">
          <h2>{own ? 'Log hours' : 'Add hours for this member'}</h2>
          <Err msg={act.error} />
          <form className="grid" onSubmit={add}>
            <Field label="Date completed"><input type="date" value={f.completed_on} max={today()} onChange={set('completed_on')} required /></Field>
            <Field label="Hours"><input type="number" min={0.25} step={0.25} max={100} value={f.hours} onChange={set('hours')} required /></Field>
            <Field label="Topic" wide><input value={f.topic} onChange={set('topic')} required maxLength={200} /></Field>
            <Field label="Category"><select value={f.category} onChange={set('category')}>{CME_CATEGORIES.map((c) => <option key={c}>{c}</option>)}</select></Field>
            <Field label="Provider / instructor"><input value={f.provider} onChange={set('provider')} maxLength={120} /></Field>
            <Field label="Certificate (PDF or photo)" wide hint="Attach the completion certificate so the reviewer can verify the hours.">
              <input key={fileKey} type="file" accept="application/pdf,image/png,image/jpeg,image/webp,image/heic" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
            </Field>
            <div className="actions wide"><button className="primary" disabled={act.busy}>{act.busy ? 'Saving…' : own ? 'Log my hours' : 'Add hours'}</button></div>
          </form>
          {own && <p className="muted small">Hours count toward your requirement once a supervisor has verified them.</p>}
        </section>
      )}
      <section className="card stack">
        <h2>Record</h2>
        <div className="tablewrap">
          <Table>
            <thead><tr><th>Date</th><th>Topic</th><th>Category</th><th>Provider</th><th className="num">Hours</th><th>Status</th><th>Certificate</th><th /></tr></thead>
            <tbody>
              {data.records.map((r: any) => (
                <tr key={r.id} className={r.in_cycle ? '' : 'inactive'}>
                  <td>{fmtDate(r.completed_on)}{!r.in_cycle && <small className="muted"> · outside cycle</small>}</td><td>{r.topic}{r.from_class && <small className="muted"> · class</small>}</td>
                  <td>{r.category}</td><td>{r.provider || '—'}</td><td className="num">{Number(r.hours)}</td>
                  <td>{r.state === 'verified' ? <span className="chip cme-ok">Verified by {r.reviewer}</span> : r.state === 'rejected' ? <><span className="chip cme-bad">Not accepted</span><small className="muted"> {r.review_note}</small></> : <span className="chip cme-neutral">Waiting for review</span>}</td>
                  <td>{r.proof_url ? <a href={r.proof_url} target="_blank" rel="noreferrer">View</a> : '—'}</td>
                  <td>{(manage || (own && r.state !== 'verified')) && <button className="small ghost" disabled={act.busy} onClick={() => { if (confirm('Remove this entry?')) act.run(async () => { await mut(api.cme.removeRecord, { id: r.id }); }); }}>Remove</button>}</td>
                </tr>
              ))}
              {!data.records.length && <tr><td colSpan={8} className="muted">No CME recorded yet.</td></tr>}
            </tbody>
          </Table>
        </div>
      </section>
    </div>
  );
}

function ClassForm({ cls, onClose }: { cls?: any; onClose: () => void }) {
  const local = (ts: number) => { const d = new Date(ts - new Date(ts).getTimezoneOffset() * 60_000); return d.toISOString().slice(0, 16); };
  const [f, setF] = useState({ starts: cls ? local(cls.starts_at) : '', topic: cls?.topic ?? '', category: cls?.category ?? 'General', hours: cls ? String(cls.hours) : '', instructor: cls?.instructor ?? '', location: cls?.location ?? '', notes: cls?.notes ?? '', capacity: cls?.capacity ? String(cls.capacity) : '' });
  const act = useAction();
  const set = (k: string) => (e: any) => setF({ ...f, [k]: e.target.value });
  const save = (e: React.FormEvent) => {
    e.preventDefault();
    act.run(async () => {
      await mut(api.cme.saveClass, { id: cls?.id, starts_at: new Date(f.starts).getTime(), topic: f.topic, category: f.category, hours: Number(f.hours), instructor: f.instructor, location: f.location, notes: f.notes, capacity: f.capacity ? Number(f.capacity) : undefined });
      onClose();
    });
  };
  return (
    <Modal title={cls ? 'Edit class' : 'Schedule a class'} onClose={onClose} wide>
      <form className="grid" onSubmit={save}>
        <Err msg={act.error} />
        <Field label="Topic" wide><input value={f.topic} onChange={set('topic')} required maxLength={200} autoFocus /></Field>
        <Field label="Date and time"><input type="datetime-local" value={f.starts} onChange={set('starts')} required /></Field>
        <Field label="CME hours"><input type="number" min={0.25} step={0.25} max={100} value={f.hours} onChange={set('hours')} required /></Field>
        <Field label="Category"><select value={f.category} onChange={set('category')}>{CME_CATEGORIES.map((c) => <option key={c}>{c}</option>)}</select></Field>
        <Field label="Seats" hint="Leave empty for no limit"><input type="number" min={1} step={1} value={f.capacity} onChange={set('capacity')} /></Field>
        <Field label="Instructor"><input value={f.instructor} onChange={set('instructor')} maxLength={120} /></Field>
        <Field label="Location"><input value={f.location} onChange={set('location')} maxLength={200} /></Field>
        <Field label="Notes" wide><textarea rows={3} value={f.notes} onChange={set('notes')} maxLength={1000} /></Field>
        <div className="actions wide"><button type="button" className="ghost" onClick={onClose}>Cancel</button><button className="primary" disabled={act.busy}>{cls ? 'Save' : 'Schedule class'}</button></div>
      </form>
    </Modal>
  );
}

function Attendance({ cls, members, onClose }: { cls: any; members: any[]; onClose: () => void }) {
  const [present, setPresent] = useState<Set<string>>(new Set(cls.people.map((p: any) => p.member_id)));
  const [extra, setExtra] = useState('');
  const act = useAction();
  const listed = new Set(cls.people.map((p: any) => p.member_id));
  const walkIns = members.filter((m) => present.has(m.id) && !listed.has(m.id));
  const toggle = (id: string) => { const n = new Set(present); if (n.has(id)) n.delete(id); else n.add(id); setPresent(n); };
  const close = () => {
    if (!confirm(`Close this class and credit ${cls.hours} verified hours to ${present.size} member${present.size === 1 ? '' : 's'}? This cannot be undone.`)) return;
    act.run(async () => { await mut(api.cme.completeClass, { class_id: cls.id, attended: [...present] as any }); onClose(); });
  };
  return (
    <Modal title={`Attendance: ${cls.topic}`} onClose={onClose} wide>
      <div className="stack">
        <Err msg={act.error} />
        <p className="muted">Tick everyone who was there. Each person ticked gets {hrs(cls.hours)} of verified {cls.category} CME dated {fmtDate(cls.starts_at)}.</p>
        <div className="roles">
          {[...cls.people, ...walkIns.map((m) => ({ member_id: m.id, unit_number: m.unit_number, name: `${m.name} (walk-in)` }))].map((p: any) => (
            <label key={p.member_id} className="check"><input type="checkbox" checked={present.has(p.member_id)} onChange={() => toggle(p.member_id)} /><span><b>{p.unit_number}</b> {p.name}</span></label>
          ))}
          {!cls.people.length && !walkIns.length && <p className="muted">Nobody signed up. Add the people who came below.</p>}
        </div>
        <div className="filters">
          <Field label="Add someone who did not sign up">
            <select value={extra} onChange={(e) => { if (e.target.value) toggle(e.target.value); setExtra(''); }}>
              <option value="">Choose a member…</option>
              {members.filter((m) => !present.has(m.id) && !listed.has(m.id)).map((m) => <option key={m.id} value={m.id}>{m.unit_number} {m.name}</option>)}
            </select>
          </Field>
        </div>
        <div className="actions"><button type="button" className="ghost" onClick={onClose}>Cancel</button><button className="primary" disabled={act.busy} onClick={close}>Close class and credit {present.size}</button></div>
      </div>
    </Modal>
  );
}

export function Classes() {
  const { me } = useAuth();
  const { data, error } = useQ(api.cme.classes);
  const manage = !!data?.can_manage;
  const roster = useQ(api.cme.roster, manage ? {} : 'skip');
  const [edit, setEdit] = useState<any>(), [attend, setAttend] = useState<any>();
  const act = useAction();
  if (!data) return error ? <Err msg={error} /> : <Loading />;
  const upcoming = data.classes.filter((c: any) => c.status === 'scheduled').reverse(), past = data.classes.filter((c: any) => c.status !== 'scheduled');
  const canJoin = me.roles.includes('member');
  return (
    <div className="stack">
      <Err msg={act.error} />
      {manage && <div className="actions"><button className="primary" onClick={() => setEdit({})}>+ Schedule a class</button></div>}
      {!upcoming.length && <div className="empty"><strong>No classes scheduled</strong><p>{manage ? 'Schedule a class and members can sign up from their phones.' : 'New classes will appear here.'}</p></div>}
      <div className="class-list">
        {upcoming.map((c: any) => {
          const full = c.capacity !== null && c.signed_up >= c.capacity;
          return (
            <article key={c.id} className="card class-card">
              <header><div><p className="eyebrow">{fmtDateTime(c.starts_at)}</p><h2>{c.topic}</h2></div><span className="chip cme-neutral">{hrs(c.hours)} · {c.category}</span></header>
              <p className="muted">{[c.instructor && `Instructor: ${c.instructor}`, c.location].filter(Boolean).join(' · ') || 'Details to follow'}</p>
              {c.notes && <p>{c.notes}</p>}
              <footer>
                <span className="muted small">{c.signed_up} signed up{c.capacity !== null ? ` of ${c.capacity} seats` : ''}{c.mine ? ' · you are signed up' : ''}</span>
                <span className="actions">
                  {canJoin && (c.mine
                    ? <button disabled={act.busy} onClick={() => act.run(async () => { await mut(api.cme.signUp, { class_id: c.id, on: false }); })}>Withdraw</button>
                    : <button className="primary" disabled={act.busy || full} onClick={() => act.run(async () => { await mut(api.cme.signUp, { class_id: c.id, on: true }); })}>{full ? 'Full' : 'Sign up'}</button>)}
                  {manage && <button onClick={() => setEdit(c)}>Edit</button>}
                  {manage && <button onClick={() => setAttend(c)}>Take attendance</button>}
                  {manage && <button className="ghost" disabled={act.busy} onClick={() => { if (confirm(`Cancel "${c.topic}"?`)) act.run(async () => { await mut(api.cme.cancelClass, { class_id: c.id }); }); }}>Cancel class</button>}
                </span>
              </footer>
            </article>
          );
        })}
      </div>
      {!!past.length && (
        <section className="card stack">
          <h2>Past classes</h2>
          <div className="tablewrap">
            <Table>
              <thead><tr><th>Date</th><th>Topic</th><th>Category</th><th className="num">Hours</th><th>Result</th></tr></thead>
              <tbody>{past.map((c: any) => (
                <tr key={c.id}><td>{fmtDate(c.starts_at)}</td><td>{c.topic}</td><td>{c.category}</td><td className="num">{Number(c.hours)}</td>
                  <td>{c.status === 'cancelled' ? 'Cancelled' : manage ? `${c.people.filter((p: any) => p.attended).length} attended` : c.attended ? 'Attended - hours credited' : c.mine ? 'Signed up, not marked present' : 'Completed'}</td></tr>
              ))}</tbody>
            </Table>
          </div>
        </section>
      )}
      {edit && <ClassForm cls={edit.id ? edit : undefined} onClose={() => setEdit(undefined)} />}
      {attend && <Attendance cls={attend} members={roster.data?.members ?? []} onClose={() => setAttend(undefined)} />}
    </div>
  );
}

function Requirements({ reqs }: { reqs: any[] }) {
  const [edit, setEdit] = useState<any>();
  const act = useAction();
  const save = (e: React.FormEvent) => {
    e.preventDefault();
    act.run(async () => {
      await mut(api.cme.setRequirement, { cert_level: edit.cert_level, cycle_months: Number(edit.cycle_months), total_hours: Number(edit.total_hours), categories: CME_CATEGORIES.map((k) => ({ k, n: Number(edit.cat[k] || 0) })).filter((c) => c.n > 0) });
      setEdit(undefined);
    });
  };
  return (
    <section className="card stack">
      <h2>Requirements by certification level</h2>
      <p className="muted">Hours a member must have verified in each recertification cycle. The cycle ends on the member's certification expiry date. Levels marked "starting point" use a common national figure until you set your own.</p>
      <div className="tablewrap">
        <Table>
          <thead><tr><th>Level</th><th className="num">Total hours</th><th className="num">Cycle</th><th>Category minimums</th><th /></tr></thead>
          <tbody>{reqs.map((r) => (
            <tr key={r.cert_level}><td><b>{r.cert_level}</b>{!r.custom && r.total_hours > 0 && <small className="muted"> · starting point</small>}</td><td className="num">{r.total_hours || '—'}</td><td className="num">{r.cycle_months} months</td>
              <td>{r.categories.map((c: any) => `${c.k} ${c.n} h`).join(', ') || '—'}</td>
              <td><button className="small" onClick={() => setEdit({ ...r, cat: Object.fromEntries(r.categories.map((c: any) => [c.k, String(c.n)])) })}>Edit</button></td></tr>
          ))}</tbody>
        </Table>
      </div>
      {edit && (
        <Modal title={`CME requirement: ${edit.cert_level}`} onClose={() => setEdit(undefined)} wide>
          <form className="grid" onSubmit={save}>
            <Err msg={act.error} />
            <Field label="Total hours per cycle" hint="0 = no requirement"><input type="number" min={0} max={500} step={0.5} value={edit.total_hours} onChange={(e) => setEdit({ ...edit, total_hours: e.target.value })} required /></Field>
            <Field label="Cycle length (months)"><input type="number" min={6} max={60} step={1} value={edit.cycle_months} onChange={(e) => setEdit({ ...edit, cycle_months: e.target.value })} required /></Field>
            <fieldset className="wide roles"><legend>Minimum hours in a category (optional)</legend>
              <div className="grid">{CME_CATEGORIES.map((k) => <Field key={k} label={k}><input type="number" min={0} max={500} step={0.5} value={edit.cat[k] ?? ''} onChange={(e) => setEdit({ ...edit, cat: { ...edit.cat, [k]: e.target.value } })} /></Field>)}</div>
            </fieldset>
            <div className="actions wide"><button type="button" className="ghost" onClick={() => setEdit(undefined)}>Cancel</button><button className="primary" disabled={act.busy}>Save requirement</button></div>
          </form>
        </Modal>
      )}
    </section>
  );
}

export function Oversight({ onOpen }: { onOpen: (memberId: string) => void }) {
  const { data, error } = useQ(api.cme.roster);
  const [reject, setReject] = useState<any>(), [note, setNote] = useState('');
  const act = useAction();
  if (!data) return error ? <Err msg={error} /> : <Loading />;
  const count = (s: string) => data.members.filter((m: any) => m.status === s).length;
  const download = () => {
    const cols = ['Unit', 'Name', 'Level', 'Cycle start', 'Cycle end', 'Days left', 'Required', 'Verified', 'Pending', 'Remaining', 'Status'];
    const q = (x: unknown) => `"${String(x ?? '').replace(/"/g, '""')}"`;
    const lines = data.members.map((m: any) => [m.unit_number, m.name, m.cert_level, m.cycle_start, m.cycle_end, m.days_left, m.required, m.verified, m.pending, m.remaining, STATUS[m.status]?.[0]].map(q).join(','));
    const url = URL.createObjectURL(new Blob([[cols.join(','), ...lines].join('\r\n')], { type: 'text/csv' }));
    Object.assign(document.createElement('a'), { href: url, download: `cme_compliance_${today()}.csv` }).click();
  };
  return (
    <div className="stack">
      <Err msg={act.error} />
      <div className="tiles">
        <div className="tile"><span className="muted">Complete</span><strong>{count('complete')}</strong><small className="muted">of {data.members.length} responding members</small></div>
        <div className="tile"><span className="muted">Due within 90 days</span><strong>{count('due_soon')}</strong><small className="muted">short of hours</small></div>
        <div className="tile"><span className="muted">Overdue</span><strong>{count('overdue')}</strong><small className="muted">certification date passed</small></div>
        <div className="tile"><span className="muted">Waiting for review</span><strong>{data.queue.length}</strong><small className="muted">entries</small></div>
      </div>
      {data.can_manage && (
        <section className="card stack">
          <h2>Review queue</h2>
          <div className="tablewrap">
            <Table>
              <thead><tr><th>Unit</th><th>Date</th><th>Topic</th><th>Category</th><th>Provider</th><th className="num">Hours</th><th>Certificate</th><th /></tr></thead>
              <tbody>
                {data.queue.map((r: any) => (
                  <tr key={r.id}><td><b>{r.unit_number}</b> {r.name}</td><td>{fmtDate(r.completed_on)}</td><td>{r.topic}</td><td>{r.category}</td><td>{r.provider || '—'}</td><td className="num">{Number(r.hours)}</td>
                    <td>{r.proof_url ? <a href={r.proof_url} target="_blank" rel="noreferrer">View</a> : <span className="muted">None attached</span>}</td>
                    <td><span className="actions"><button className="small primary" disabled={act.busy} onClick={() => act.run(async () => { await mut(api.cme.review, { id: r.id, approve: true }); })}>Verify</button>
                      <button className="small" disabled={act.busy} onClick={() => { setNote(''); setReject(r); }}>Do not accept</button></span></td></tr>
                ))}
                {!data.queue.length && <tr><td colSpan={8} className="muted">Nothing is waiting for review.</td></tr>}
              </tbody>
            </Table>
          </div>
        </section>
      )}
      <section className="card stack">
        <div className="bar"><h2>Standing by member</h2><button onClick={download}>Download CSV</button></div>
        <div className="tablewrap">
          <Table>
            <thead><tr><th>Unit</th><th>Name</th><th>Level</th><th>Cycle ends</th><th className="num">Verified</th><th className="num">Pending</th><th className="num">Still needed</th><th>Status</th><th /></tr></thead>
            <tbody>{data.members.map((m: any) => (
              <tr key={m.id}><td><b>{m.unit_number}</b></td><td>{m.name}</td><td>{m.cert_level}</td>
                <td>{m.cycle_end ? <>{fmtDate(m.cycle_end)} <small className="muted">{m.days_left < 0 ? `${-m.days_left} d ago` : `${m.days_left} d`}</small></> : <span className="muted">No expiry date</span>}</td>
                <td className="num">{m.verified} / {m.required}</td><td className="num">{m.pending || '—'}</td><td className="num">{m.remaining || '—'}</td><td><CmeStatus s={m.status} /></td>
                <td><button className="small" onClick={() => onOpen(m.id)}>Open</button></td></tr>
            ))}</tbody>
          </Table>
        </div>
      </section>
      {data.can_manage && <Requirements reqs={data.requirements} />}
      {reject && (
        <Modal title={`Do not accept: ${reject.topic}`} onClose={() => setReject(undefined)}>
          <form className="stack" onSubmit={(e) => { e.preventDefault(); act.run(async () => { await mut(api.cme.review, { id: reject.id, approve: false, note }); setReject(undefined); }); }}>
            <p className="muted">{reject.unit_number} {reject.name} will see this reason next to the entry. The hours will not count.</p>
            <Field label="Reason"><input value={note} onChange={(e) => setNote(e.target.value)} required maxLength={300} autoFocus /></Field>
            <div className="actions"><button type="button" className="ghost" onClick={() => setReject(undefined)}>Cancel</button><button className="danger" disabled={act.busy}>Do not accept</button></div>
          </form>
        </Modal>
      )}
    </div>
  );
}
