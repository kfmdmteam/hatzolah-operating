import { useState } from 'react';
import { Link } from 'react-router-dom';
import { DISPOSITIONS, NATURES, STATUS_LABEL } from '../../../shared.ts';
import { api, get, post } from '../api.ts';
import { Err, Field, Loading, Modal, Priority, Status, fmtDur, fmtTime, isStaff, useAction, useAuth, useLoad, useNow } from '../ui.tsx';

const NEXT: Record<string, string[]> = {
  dispatched: ['enroute'], enroute: ['on_scene'], on_scene: ['transporting', 'cleared'], transporting: ['at_hospital'], at_hospital: ['cleared'], cleared: [],
};
const VERB: Record<string, string> = { enroute: 'En route', on_scene: 'On scene', transporting: 'Transporting', at_hospital: 'At hospital', cleared: 'Clear me' };
export const useLookups = () => useLoad(() => get('/api/lookups'), []).data ?? { vehicles: [], hospitals: [], zones: [] };

export function CallForm({ call, onClose }: { call?: any; onClose: () => void }) {
  const { zones } = useLookups();
  const [f, setF] = useState({
    priority: call?.priority ?? 2, nature: call?.nature ?? '', zone: call?.zone ?? '',
    address: '', apt: '', cross_street: '', callback_phone: '', caller_name: '', patient_info: '', notes: '', ...(call?.details ?? {}),
  });
  const act = useAction();
  const set = (k: string) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => setF({ ...f, [k]: e.target.value });
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const { priority, nature, zone, ...details } = f;
    act.run(async () => {
      await api(call ? 'PATCH' : 'POST', call ? `/api/calls/${call.id}` : '/api/calls', { priority: Number(priority), nature, zone, details });
      onClose();
    });
  };
  return (
    <Modal title={call ? `Edit call ${call.call_number}` : 'New call'} onClose={onClose} wide>
      <form onSubmit={submit} className="grid">
        <Err msg={act.error} />
        <Field label="Address" wide><input value={f.address} onChange={set('address')} autoFocus required maxLength={200} /></Field>
        <Field label="Apt / floor"><input value={f.apt} onChange={set('apt')} maxLength={40} /></Field>
        <Field label="Cross street"><input value={f.cross_street} onChange={set('cross_street')} maxLength={120} /></Field>
        <Field label="Nature of call">
          <select value={f.nature} onChange={set('nature')} required>
            <option value="">Choose…</option>
            {NATURES.map((n) => <option key={n}>{n}</option>)}
          </select>
        </Field>
        <Field label="Priority">
          <select value={f.priority} onChange={set('priority')}>
            <option value={1}>1 – Life-threatening</option><option value={2}>2 – Urgent</option><option value={3}>3 – Non-urgent</option>
          </select>
        </Field>
        <Field label="Callback phone"><input value={f.callback_phone} onChange={set('callback_phone')} inputMode="tel" maxLength={40} /></Field>
        <Field label="Caller name"><input value={f.caller_name} onChange={set('caller_name')} maxLength={80} /></Field>
        <Field label="Patient (age / sex)"><input value={f.patient_info} onChange={set('patient_info')} maxLength={120} placeholder="e.g. 70 M" /></Field>
        <Field label="Zone / area">
          <input value={f.zone} onChange={set('zone')} list="zones" maxLength={60} />
          <datalist id="zones">{zones.map((z: string) => <option key={z} value={z} />)}</datalist>
        </Field>
        <Field label="Notes" wide><textarea value={f.notes} onChange={set('notes')} rows={2} maxLength={2000} /></Field>
        <div className="actions wide">
          <button type="button" className="ghost" onClick={onClose}>Cancel</button>
          <button className="primary" disabled={act.busy}>{call ? 'Save changes' : 'Create call'}</button>
        </div>
      </form>
    </Modal>
  );
}

export function CloseDialog({ call, onClose }: { call: any; onClose: () => void }) {
  const { me } = useAuth();
  const { hospitals } = useLookups();
  const [disposition, setDisposition] = useState(''), [hospital, setHospital] = useState('');
  const act = useAction();
  const close = (cancel: boolean) => act.run(async () => {
    await post(`/api/calls/${call.id}/close`, cancel ? { cancel } : { disposition, hospital_id: disposition === 'Transported' && hospital ? hospital : null });
    onClose();
  });
  return (
    <Modal title={`Close call ${call.call_number}`} onClose={onClose}>
      <form className="stack" onSubmit={(e) => { e.preventDefault(); close(false); }}>
        <Err msg={act.error} />
        <Field label="Disposition">
          <select value={disposition} onChange={(e) => setDisposition(e.target.value)} required autoFocus>
            <option value="">Choose…</option>
            {DISPOSITIONS.map((d) => <option key={d}>{d}</option>)}
          </select>
        </Field>
        {disposition === 'Transported' && (
          <Field label="Hospital">
            <select value={hospital} onChange={(e) => setHospital(e.target.value)}>
              <option value="">Not recorded</option>
              {hospitals.filter((h: any) => h.active).map((h: any) => <option key={h.id} value={h.id}>{h.name}</option>)}
            </select>
          </Field>
        )}
        <p className="muted small">Closing clears every unit on the call.</p>
        <div className="actions">
          {isStaff(me) && <button type="button" className="danger" disabled={act.busy} onClick={() => close(true)}>Cancel call instead</button>}
          <button className="primary" disabled={act.busy}>Close call</button>
        </div>
      </form>
    </Modal>
  );
}

export function ResponderRow({ call, r }: { call: any; r: any }) {
  const { me } = useAuth();
  const act = useAction();
  const set = (status: string) => act.run(() => post(`/api/calls/${call.id}/responders/${r.member_id}/status`, { status }));
  const open = call.status !== 'closed' && call.status !== 'cancelled';
  return (
    <li className="responder">
      <strong>{r.unit_number}</strong> <span className="muted">{r.first_name} {r.last_name}{r.cert_level === 'Paramedic' ? ' · Medic' : ''}{r.call_sign ? ` · ${r.call_sign}` : ''}</span>
      <Status s={r.status} />
      {open && isStaff(me) && r.member_id !== me.id && (
        <select aria-label={`Set status for ${r.unit_number}`} value="" disabled={act.busy} onChange={(e) => e.target.value && set(e.target.value)}>
          <option value="">Set…</option>
          {Object.keys(VERB).filter((s) => s !== r.status).map((s) => <option key={s} value={s}>{STATUS_LABEL[s]}</option>)}
        </select>
      )}
      {act.error && <span className="errtext">{act.error}</span>}
    </li>
  );
}

function CallCard({ call, members }: { call: any; members: any[] }) {
  const { me } = useAuth();
  const now = useNow();
  const act = useAction();
  const [closing, setClosing] = useState(false);
  const mine = call.responders.find((r: any) => r.member_id === me.id && r.status !== 'cleared');
  const onCall = new Set(call.responders.filter((r: any) => r.status !== 'cleared').map((r: any) => r.member_id));
  const d = call.details;
  const age = (now - new Date(call.created_at).getTime()) / 1000;
  const waiting = call.status === 'pending' || call.status === 'dispatched';
  return (
    <article className={`call p${call.priority}${waiting && age > 120 ? ' late' : ''}`}>
      <header>
        <Priority p={call.priority} />
        <h3>{call.nature}</h3>
        <Status s={call.status} />
        <span className="timer" title="Time since call was created">{fmtDur(age)}</span>
      </header>
      <p className="addr">{d.address}{d.apt && <> · <b>Apt {d.apt}</b></>}{d.cross_street && <span className="muted"> (x {d.cross_street})</span>}</p>
      <p className="meta">
        <Link to={`/calls/${call.id}`}>#{call.call_number}</Link> · {fmtTime(call.created_at)}
        {call.zone && <> · {call.zone}</>}{d.patient_info && <> · Pt: {d.patient_info}</>}
        {d.callback_phone && <> · <a href={`tel:${d.callback_phone}`}>{d.callback_phone}</a></>}
      </p>
      {d.notes && <p className="notes">{d.notes}</p>}
      <ul className="responders">
        {call.responders.filter((r: any) => r.status !== 'cleared').map((r: any) => <ResponderRow key={r.member_id} call={call} r={r} />)}
        {!onCall.size && <li className="muted">No units assigned</li>}
      </ul>
      <Err msg={act.error} />
      <footer>
        {mine
          ? NEXT[mine.status].map((s) => (
            <button key={s} className={s === 'cleared' ? '' : 'primary big'} disabled={act.busy}
              onClick={() => act.run(() => post(`/api/calls/${call.id}/responders/${me.id}/status`, { status: s }))}>{VERB[s]}</button>
          ))
          : me.role !== 'dispatcher' && <button className="primary big" disabled={act.busy} onClick={() => act.run(() => post(`/api/calls/${call.id}/responders`, {}))}>I'm responding</button>}
        {isStaff(me) && (
          <select aria-label="Assign a unit" value="" disabled={act.busy}
            onChange={(e) => e.target.value && act.run(() => post(`/api/calls/${call.id}/responders`, { member_id: e.target.value }))}>
            <option value="">Assign unit…</option>
            {members.filter((m) => m.active && !onCall.has(m.id) && m.role !== 'dispatcher')
              .sort((a, b) => Number(b.on_duty && !b.busy) - Number(a.on_duty && !a.busy) || a.unit_number.localeCompare(b.unit_number, undefined, { numeric: true }))
              .map((m) => <option key={m.id} value={m.id}>{m.unit_number} {m.first_name} {m.last_name}{m.busy ? ' (on a call)' : m.on_duty ? ' (available)' : ' (off duty)'}</option>)}
          </select>
        )}
        {(isStaff(me) || mine) && <button onClick={() => setClosing(true)}>Close call…</button>}
      </footer>
      {closing && <CloseDialog call={call} onClose={() => setClosing(false)} />}
    </article>
  );
}

export function Board() {
  const { me, reload: reloadMe } = useAuth();
  const calls = useLoad(() => get('/api/calls/active'), [], ['calls']);
  const roster = useLoad(() => get('/api/members'), [], ['members', 'calls']);
  const [creating, setCreating] = useState(false);
  const duty = useAction();
  const members: any[] = roster.data?.members ?? [];
  const setDuty = (id: string, on_duty: boolean) => duty.run(async () => {
    await api('PUT', `/api/members/${id}/duty`, { on_duty });
    if (id === me.id) await reloadMe();
  });
  const meRow = members.find((m) => m.id === me.id);
  const onDuty = meRow?.on_duty ?? me.on_duty;
  const available = members.filter((m) => m.active && m.on_duty && !m.busy);
  const busy = members.filter((m) => m.active && m.busy);
  return (
    <div className="board">
      <section>
        <div className="bar">
          <h1>Active calls {calls.data && <span className="count">{calls.data.calls.length}</span>}</h1>
          {isStaff(me) && <button className="primary" onClick={() => setCreating(true)}>+ New call</button>}
        </div>
        <Err msg={calls.error && `${calls.error} — showing the last data received.`} />
        {!calls.data ? !calls.error && <Loading /> : calls.data.calls.length === 0
          ? <div className="empty">No active calls.</div>
          : <div className="calls">{calls.data.calls.map((c: any) => <CallCard key={c.id} call={c} members={members} />)}</div>}
      </section>
      <aside>
        <div className="bar">
          <h2>Units</h2>
          {me.role !== 'dispatcher' && <button className={onDuty ? '' : 'primary'} disabled={duty.busy} onClick={() => setDuty(me.id, !onDuty)}>{onDuty ? 'Go off duty' : "I'm available"}</button>}
        </div>
        <Err msg={duty.error || roster.error} />
        <h3 className="sub">Available <span className="count">{available.length}</span></h3>
        <ul className="units">
          {available.map((m) => (
            <li key={m.id}>
              <strong>{m.unit_number}</strong> <span>{m.first_name} {m.last_name}</span>
              {m.cert_level === 'Paramedic' && <span className="chip">Medic</span>}
              {isStaff(me) && m.id !== me.id && <button className="ghost small" onClick={() => setDuty(m.id, false)} title="Mark off duty">✕</button>}
            </li>
          ))}
          {!available.length && <li className="muted">No one is marked available</li>}
        </ul>
        <h3 className="sub">On a call <span className="count">{busy.length}</span></h3>
        <ul className="units">{busy.map((m) => <li key={m.id}><strong>{m.unit_number}</strong> <span>{m.first_name} {m.last_name}</span></li>)}</ul>
      </aside>
      {creating && <CallForm onClose={() => setCreating(false)} />}
    </div>
  );
}
