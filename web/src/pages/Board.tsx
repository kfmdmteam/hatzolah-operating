import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { DISPOSITIONS, NATURES, STATUS_LABEL } from '../../../shared.ts';
import { api, mut, useQ } from '../api.ts';
import { currentSubscription, pushSupported } from '../push.ts';
import { Err, Field, Loading, Modal, Priority, Status, fmtDur, fmtTime, has, isStaff, useAction, useAuth, useNow } from '../ui.tsx';

const REQUESTS = ['ALS / paramedics', 'Police', 'Fire department', 'Additional units', 'Mutual aid ambulance'];

const NEXT: Record<string, string[]> = {
  dispatched: ['enroute'], enroute: ['on_scene'], on_scene: ['transporting', 'cleared'], transporting: ['at_hospital'], at_hospital: ['cleared'], cleared: [],
};
const VERB: Record<string, string> = { enroute: 'En route', on_scene: 'On scene', transporting: 'Transporting', at_hospital: 'At hospital', cleared: 'Clear me' };
export const useLookups = (): { vehicles: any[]; hospitals: any[]; zones: string[] } => useQ(api.ops.lookups).data ?? { vehicles: [], hospitals: [], zones: [] };

const ALARM_TEXT: Record<string, string> = { unassigned: 'NO UNIT ASSIGNED', not_enroute: 'NO UNIT EN ROUTE', not_on_scene: 'NO UNIT ON SCENE', unit_silent: 'UNIT SILENT - CHECK ON CREW' };
// The board's clock is the server's clock: timers and deadlines never depend on a phone's own time setting.
let clockOffset = 0;
const serverNow = () => Date.now() + clockOffset;

function beep(times: number) {
  try {
    const ctx = new AudioContext();
    for (let i = 0; i < times; i++) {
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.frequency.value = 880; o.connect(g); g.connect(ctx.destination);
      g.gain.setValueAtTime(0.25, ctx.currentTime + i * 0.35); g.gain.setValueAtTime(0, ctx.currentTime + i * 0.35 + 0.2);
      o.start(ctx.currentTime + i * 0.35); o.stop(ctx.currentTime + i * 0.35 + 0.22);
    }
    setTimeout(() => ctx.close(), times * 350 + 300);
  } catch { /* sound is a convenience; never let it break the board */ }
}

export function CallForm({ call, onClose }: { call?: any; onClose: () => void }) {
  const { zones } = useLookups();
  // One id per form: if the request is retried (double tap, flaky link) the server returns the same call instead of making two.
  const requestId = useRef(crypto.randomUUID());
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
      if (call) await mut(api.calls.update, { id: call.id, priority: Number(priority), nature, zone, details });
      else await mut(api.calls.create, { request_id: requestId.current, priority: Number(priority), nature, zone, details });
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
    await mut(api.calls.close, cancel ? { id: call.id, cancel } : { id: call.id, disposition, hospital_id: disposition === 'Transported' && hospital ? (hospital as any) : undefined });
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
  const set = (status: string) => act.run(() => mut(api.calls.setStatus, { id: call.id, member_id: r.member_id, status: status as any }));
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

function CallCard({ call, members, vehicles, deadlines }: { call: any; members: any[]; vehicles: any[]; deadlines: any }) {
  const { me } = useAuth();
  useNow();
  const now = serverNow();
  const act = useAction();
  const [closing, setClosing] = useState(false);
  const mine = call.responders.find((r: any) => r.member_id === me.id && r.status !== 'cleared');
  const onCall = new Set(call.responders.filter((r: any) => r.status !== 'cleared').map((r: any) => r.member_id));
  const d = call.details;
  const age = (now - call.created_at) / 1000;
  const alarms: any[] = call.alarms.filter((a: any) => !a.cleared_at);
  // Next unmet deadline, counted down in the open so nobody is surprised by an alarm.
  const p = Math.min(3, Math.max(1, call.priority)) - 1;
  const next = !onCall.size && !call.on_scene_at ? ['a unit must be assigned', deadlines.unassigned[p]]
    : !call.enroute_at && !call.on_scene_at ? ['a unit must be en route', deadlines.not_enroute[p]]
    : !call.on_scene_at ? ['a unit must be on scene', deadlines.not_on_scene[p]] : null;
  const left = next ? (next[1] as number) / 1000 - age : 0;
  return (
    <article className={`call p${call.priority}${alarms.length ? ' late' : ''}`}>
      <header>
        <Priority p={call.priority} />
        <h3>{call.nature}</h3>
        {call.als_requested_at && <span className="chip p1">ALS</span>}
        <Status s={call.status} />
        <span className="timer" title="Time since call was created"><small>Elapsed</small>{fmtDur(age)}</span>
      </header>
      {alarms.map((a) => <div key={a.kind} className="alarm" role="alert">⚠ {ALARM_TEXT[a.kind] ?? a.kind} <span>since {fmtTime(a.at)}</span></div>)}
      {next && left > 0 && <div className={left < 30 ? 'deadline soon' : 'deadline'}>{next[0]} within {fmtDur(left)}</div>}
      <p className="addr">{d.address}{d.apt && <> · <b>Apt {d.apt}</b></>}{d.cross_street && <span className="muted"> (x {d.cross_street})</span>}</p>
      <p className="meta">
        <Link to={`/calls/${call.id}`}>#{call.call_number}</Link> · {fmtTime(call.created_at)}
        {call.zone && <> · {call.zone}</>}{d.patient_info && <> · Pt: {d.patient_info}</>}
        {d.callback_phone && <> · <a href={`tel:${d.callback_phone}`}>{d.callback_phone}</a></>}
      </p>
      {d.notes && <p className="notes">{d.notes}</p>}
      {isStaff(me) && call.alert.attempts > 0 && <p className={call.alert.failed ? 'meta errtext' : 'meta'}>Phone alert delivered to {call.alert.sent} device{call.alert.sent === 1 ? '' : 's'}{call.alert.failed ? ` · ${call.alert.failed} not reached` : ''}</p>}
      <ul className="responders">
        {call.responders.filter((r: any) => r.status !== 'cleared').map((r: any) => <ResponderRow key={r.member_id} call={call} r={r} />)}
        {!onCall.size && <li className="muted">No units assigned</li>}
      </ul>
      <Err msg={act.error} />
      <footer className="response-actions">
        {mine
          ? NEXT[mine.status].map((s) => (
            <button key={s} className={s === 'cleared' ? '' : 'primary big'} disabled={act.busy}
              onClick={() => act.run(() => mut(api.calls.setStatus, { id: call.id, member_id: me.id as any, status: s as any }))}>{VERB[s]}</button>
          ))
          : has(me, 'member') && <button className="primary big" disabled={act.busy} onClick={() => act.run(() => mut(api.calls.addResponder, { id: call.id }))}>I'm responding</button>}
        {isStaff(me) && (
          <select aria-label="Assign a unit" value="" disabled={act.busy}
            onChange={(e) => e.target.value && act.run(() => mut(api.calls.addResponder, { id: call.id, member_id: e.target.value as any }))}>
            <option value="">Assign unit…</option>
            {members.filter((m) => m.active && !onCall.has(m.id) && m.roles.includes('member'))
              .sort((a, b) => Number(b.on_duty && !b.busy) - Number(a.on_duty && !a.busy) || a.unit_number.localeCompare(b.unit_number, undefined, { numeric: true }))
              .map((m) => <option key={m.id} value={m.id}>{m.unit_number} {m.first_name} {m.last_name}{m.busy ? ' (on a call)' : m.on_duty ? ' (available)' : ' (off duty)'}</option>)}
          </select>
        )}
        {mine && vehicles.length > 0 && (
          <select aria-label="My vehicle" value={mine.vehicle_id ?? ''} disabled={act.busy}
            onChange={(e) => e.target.value && act.run(() => mut(api.calls.setStatus, { id: call.id, member_id: me.id as any, status: mine.status, vehicle_id: e.target.value as any }))}>
            <option value="">My vehicle…</option>
            {vehicles.filter((v) => v.in_service).map((v) => <option key={v.id} value={v.id}>{v.call_sign}</option>)}
          </select>
        )}
        {(isStaff(me) || mine) && (
          <select aria-label="Request help" value="" disabled={act.busy} onChange={(e) => e.target.value && act.run(() => mut(api.calls.request, { id: call.id, kind: e.target.value }))}>
            <option value="">Request…</option>
            {REQUESTS.map((r) => <option key={r}>{r}</option>)}
          </select>
        )}
        {(isStaff(me) || mine) && <button onClick={() => setClosing(true)}>Close call…</button>}
      </footer>
      {closing && <CloseDialog call={call} onClose={() => setClosing(false)} />}
    </article>
  );
}

function Channel() {
  const { me } = useAuth();
  const { data, error } = useQ(api.ops.messages);
  const [text, setText] = useState('');
  const act = useAction();
  const end = useRef<HTMLLIElement>(null);
  const count = data?.messages.length ?? 0;
  useEffect(() => { end.current?.scrollIntoView({ block: 'nearest' }); }, [count]);
  const send = (urgent: boolean) => {
    if (!text.trim()) return;
    if (urgent && !confirm('Send this as an alert to every member\'s phone?')) return;
    act.run(async () => { await mut(api.ops.sendMessage, { text, urgent }); setText(''); });
  };
  return (
    <>
      <h3 className="sub">Dispatch channel</h3>
      <Err msg={error || act.error} />
      <ul className="channel" aria-live="polite">
        {data?.messages.map((m: any) => (
          <li key={m.id} className={m.urgent ? 'urgent' : m.from_dispatch ? 'dispatch' : ''}>
            <span className="muted small">{fmtTime(m.at)} <b>{m.unit_number}</b>{m.urgent && ' · ALERT'}</span>{m.text}
          </li>
        ))}
        {data && !count && <li className="muted">No messages in the last 7 days.</li>}
        <li ref={end} />
      </ul>
      <form className="row" onSubmit={(e) => { e.preventDefault(); send(false); }}>
        <input value={text} onChange={(e) => setText(e.target.value)} placeholder="Message dispatch and members…" maxLength={1000} aria-label="Message" />
        <button disabled={act.busy}>Send</button>
        {isStaff(me) && <button type="button" className="danger" disabled={act.busy} onClick={() => send(true)} title="Also sends a notification to every member's phone">Alert all</button>}
      </form>
    </>
  );
}

function AlertNudge() {
  const [show, setShow] = useState(false);
  useEffect(() => { if (pushSupported()) currentSubscription().then((s) => setShow(!s)).catch(() => {}); else setShow(true); }, []);
  if (!show) return null;
  return <div className="alert notice">This device is not receiving call alerts. <Link to="/account">Turn on alerts</Link><button className="ghost small" onClick={() => setShow(false)} aria-label="Dismiss">✕</button></div>;
}

export function Board() {
  const { me } = useAuth();
  const calls = useQ(api.calls.board);
  const roster = useQ(api.members.list);
  if (calls.data) clockOffset = calls.data.now - Date.now() > 0 || Math.abs(calls.data.now - Date.now()) > 2000 ? Math.max(clockOffset, calls.data.now - Date.now()) : clockOffset;
  const [sound, setSound] = useState(() => localStorage.getItem('ems_sound') === '1');
  // Audible cue for a new call (2 beeps) or a new alarm (4). Counts are compared, so the first load is silent.
  const seen = useRef<{ calls: number; alarms: number } | null>(null);
  const nCalls = calls.data?.calls.length ?? 0;
  const nAlarms = (calls.data?.calls.reduce((n: number, c: any) => n + c.alarms.filter((a: any) => !a.cleared_at).length, 0) ?? 0) + (calls.data?.system.length ?? 0);
  useEffect(() => {
    if (!calls.data) return;
    if (seen.current && sound) { if (nAlarms > seen.current.alarms) beep(4); else if (nCalls > seen.current.calls) beep(2); }
    seen.current = { calls: nCalls, alarms: nAlarms };
  }, [nCalls, nAlarms, sound, !!calls.data]);
  const [creating, setCreating] = useState(false);
  const duty = useAction();
  const { vehicles } = useLookups();
  const desk: any[] = calls.data?.console ?? [];
  const onDesk = desk.some((d) => d.unit_number === me.unit_number);
  // While signed on to the desk this tab proves it is alive every 20 s; if it stops, the server raises "desk unattended".
  useEffect(() => {
    if (!onDesk) return;
    const beat = setInterval(() => { mut(api.watchdog.desk, { on: true, heartbeat: true }).catch(() => {}); }, 20_000);
    return () => clearInterval(beat);
  }, [onDesk]);
  const members: any[] = roster.data?.members ?? [];
  const setDuty = (id: string, on_duty: boolean) => duty.run(async () => {
    await mut(api.members.setDuty, { id: id as any, on_duty });
  });
  const meRow = members.find((m) => m.id === me.id);
  const onDuty = meRow?.on_duty ?? me.on_duty;
  const available = members.filter((m) => m.active && m.on_duty && !m.busy);
  const busy = members.filter((m) => m.active && m.busy);
  return (
    <div className="board">
      <section>
        <div className="bar">
          <h1><span className="eyebrow">Dispatch / current operations</span>Active calls {calls.data && <span className="count">{calls.data.calls.length}</span>}</h1>
          <div className="actions">
            <span className={desk.length ? 'muted' : 'errtext'}>{desk.length ? `Dispatcher on desk: ${desk.map((d) => d.unit_number).join(', ')}` : 'No dispatcher signed on to the desk'}</span>
            {has(me, 'dispatcher') && <button disabled={duty.busy} onClick={() => duty.run(() => mut(api.watchdog.desk, { on: !onDesk }))}>{onDesk ? 'Sign off desk' : 'Sign on to desk'}</button>}
            <button onClick={() => { const on = !sound; setSound(on); localStorage.setItem('ems_sound', on ? '1' : '0'); if (on) beep(1); }} aria-pressed={sound}>{sound ? 'Sound on' : 'Sound off'}</button>
            {isStaff(me) && <button className="primary" onClick={() => setCreating(true)}>+ New call</button>}
          </div>
        </div>
        {calls.data?.system.map((a: any) => <div key={a.kind} className="alarm" role="alert">⚠ {a.kind === 'desk_unattended' ? 'DISPATCH DESK UNATTENDED' : a.kind} <span>{a.detail} · since {fmtTime(a.at)}</span></div>)}
        {has(me, 'member') && <AlertNudge />}
        <Err msg={calls.error && `${calls.error} — showing the last data received.`} />
        {!calls.data ? !calls.error && <Loading /> : calls.data.calls.length === 0
          ? <div className="empty"><strong>No active calls</strong><p>New calls will appear here. Keep monitoring the radio.</p></div>
          : <div className="calls">{[...calls.data.calls].sort((a: any, b: any) => a.priority - b.priority || a.created_at - b.created_at).map((c: any) => <CallCard key={c.id} call={c} members={members} vehicles={vehicles} deadlines={calls.data!.deadlines} />)}</div>}
      </section>
      <aside>
        <div className="bar">
          <h2>Units</h2>
          {has(me, 'member') && <button className={onDuty ? '' : 'primary'} disabled={duty.busy} onClick={() => setDuty(me.id, !onDuty)}>{onDuty ? 'Go off duty' : "I'm available"}</button>}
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
        <Channel />
      </aside>
      {creating && <CallForm onClose={() => setCreating(false)} />}
    </div>
  );
}
