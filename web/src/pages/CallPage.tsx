import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, mut, useQ } from '../api.ts';
import { Err, Loading, Priority, Restricted, Status, fmtDateTime, fmtDur, fmtTime, isReviewer, isStaff, useAction, useAuth, useOpened } from '../ui.tsx';
import { CallForm, CloseDialog, ResponderRow, useLookups } from './Board.tsx';

export function CallPage() {
  const { id } = useParams();
  const { me } = useAuth();
  const nav = useNavigate();
  const opened = useOpened('call', id);
  const { data, error } = useQ(api.calls.detail, opened.state === 'ok' ? { id: id as any } : 'skip');
  const { hospitals } = useLookups();
  const [note, setNote] = useState('');
  const [dialog, setDialog] = useState<'edit' | 'close' | ''>('');
  const act = useAction();
  if (opened.state === 'restricted') return <Restricted entity="call" id={id!} onGranted={opened.retry} />;
  if (opened.state === 'error') return <Err msg={opened.error} />;
  if (error && !data) return <Err msg={error} />;
  if (!data) return <Loading />;
  const { call, events, pcrs } = data;
  const d = call.details!;
  const open = call.status !== 'closed' && call.status !== 'cancelled';
  const onCall = call.responders.some((r: any) => r.member_id === me.id);
  const gap = (a?: number, b?: number) => (a && b ? fmtDur((a - b) / 1000) : '—');
  return (
    <div className="stack call-detail">
      <div className="bar">
        <h1><Priority p={call.priority} /> {call.nature} <span className="muted">#{call.call_number}</span> <Status s={call.status} /></h1>
        <div className="actions">
          {open && isStaff(me) && <button onClick={() => setDialog('edit')}>Edit</button>}
          {open && (isStaff(me) || onCall) && <button onClick={() => setDialog('close')}>Close call…</button>}
          {!open && isStaff(me) && <button disabled={act.busy} onClick={() => act.run(() => mut(api.calls.reopen, { id: call.id }))}>Reopen</button>}
        </div>
      </div>
      <Err msg={act.error || error} />
      <div className="cols">
        <section className="card">
          <h2>Call details</h2>
          <dl>
            {call.als_requested_at && <><dt>ALS requested</dt><dd>{fmtTime(call.als_requested_at)}</dd></>}
            <dt>Received</dt><dd>{fmtDateTime(call.created_at)}</dd>
            <dt>Address</dt><dd className="detail-address">{d.address}{d.apt && ` · Apt ${d.apt}`}{d.cross_street && ` (x ${d.cross_street})`}</dd>
            <dt>Zone</dt><dd>{call.zone || '—'}</dd>
            <dt>Callback</dt><dd>{d.callback_phone ? <a href={`tel:${d.callback_phone}`}>{d.callback_phone}</a> : '—'}{d.caller_name && ` (${d.caller_name})`}</dd>
            <dt>Patient</dt><dd>{d.patient_info || '—'}</dd>
            <dt>Notes</dt><dd>{d.notes || '—'}</dd>
            {!open && <><dt>Disposition</dt><dd>{call.disposition}{call.hospital_id && ` → ${hospitals.find((h: any) => h.id === call.hospital_id)?.name ?? ''}`}</dd></>}
          </dl>
          <h2>Times</h2>
          <dl>
            <dt>First en route</dt><dd>{fmtTime(call.enroute_at)} <span className="muted">({gap(call.enroute_at, call.created_at)})</span></dd>
            <dt>First on scene</dt><dd>{fmtTime(call.on_scene_at)} <span className="muted">({gap(call.on_scene_at, call.created_at)})</span></dd>
            <dt>Transporting</dt><dd>{fmtTime(call.transporting_at)}</dd>
            <dt>At hospital</dt><dd>{fmtTime(call.at_hospital_at)}</dd>
            <dt>Closed</dt><dd>{fmtTime(call.closed_at)} <span className="muted">({gap(call.closed_at, call.created_at)})</span></dd>
          </dl>
        </section>
        <section className="card">
          <h2>Units</h2>
          <ul className="responders">
            {call.responders.map((r: any) => <ResponderRow key={r.member_id} call={call} r={r} />)}
            {!call.responders.length && <li className="muted">No units were assigned</li>}
          </ul>
          <h2>Patient care reports</h2>
          <ul className="plain">
            {pcrs.map((p: any) => (
              <li key={p.id}>
                {(isReviewer(me) || onCall) ? <Link to={`/pcrs/${p.id}`}>Report by {p.author_unit}</Link> : <>Report by {p.author_unit}</>} <Status s={p.status} />
              </li>
            ))}
            {!pcrs.length && <li className="muted">None yet</li>}
          </ul>
          {call.status !== 'cancelled' && (onCall || isReviewer(me)) && (
            <button className="primary" disabled={act.busy} onClick={() => act.run(async () => nav(`/pcrs/${(await mut(api.pcr.create, { call_id: call.id })).id}`))}>
              Start a patient care report
            </button>
          )}
        </section>
        <section className="card">
          <h2>Timeline</h2>
          <ol className="timeline">
            {events.map((e: any) => (
              <li key={e.id}><time>{fmtTime(e.at)}</time> <span>{e.kind === 'note' ? e.note : e.summary}</span> <span className="muted">{e.unit_number}</span></li>
            ))}
          </ol>
          {(isStaff(me) || onCall) && (
            <form className="row" onSubmit={(e) => { e.preventDefault(); act.run(async () => { await mut(api.calls.addNote, { id: call.id, text: note }); setNote(''); }); }}>
              <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Add a note…" maxLength={2000} required aria-label="Note" />
              <button disabled={act.busy}>Add</button>
            </form>
          )}
        </section>
      </div>
      {dialog === 'edit' && <CallForm call={call} onClose={() => setDialog('')} />}
      {dialog === 'close' && <CloseDialog call={call} onClose={() => setDialog('')} />}
    </div>
  );
}
