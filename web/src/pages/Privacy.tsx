import { useState } from 'react';
import { Link } from 'react-router-dom';
import { ROLE_INFO, type Role } from '../../../shared.ts';
import { api, get, post } from '../api.ts';
import { Err, Field, Loading, Modal, fmtDate, fmtDateTime, useAction, useLoad } from '../ui.tsx';
import { Audit } from './Admin.tsx';

function Workforce() {
  const { data, error } = useLoad(() => get('/api/privacy/workforce'), []);
  if (!data) return error ? <Err msg={error} /> : <Loading />;
  const bad = data.rows.filter((r: any) => r.issues.length).length;
  return (
    <div className="stack">
      <p className={bad ? 'errtext' : 'muted'}>{bad ? `${bad} of ${data.rows.length} people need attention.` : `All ${data.rows.length} people are in good standing.`}</p>
      <div className="tablewrap">
        <table>
          <thead><tr><th>Unit</th><th>Name</th><th>Roles</th><th>HIPAA training</th><th>Agreement signed</th><th>Two-step</th><th>Last sign-in</th><th>Needs attention</th></tr></thead>
          <tbody>
            {data.rows.map((m: any) => (
              <tr key={m.id}><td><b>{m.unit_number}</b></td><td>{m.name}</td><td>{m.roles.map((r: Role) => ROLE_INFO[r][0]).join(', ')}</td><td>{fmtDate(m.hipaa_training_on)}</td>
                <td>{m.policy_ack_version >= data.policyVersion ? fmtDate(m.policy_ack_at) : '—'}</td><td>{m.totp_enabled ? 'On' : 'Off'}</td><td>{fmtDate(m.last_login_at)}</td>
                <td className="errtext">{m.issues.join('; ')}</td></tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function AccessReport() {
  const [days, setDays] = useState(30);
  const { data, error } = useLoad(() => get(`/api/privacy/access-report?days=${days}`), [days]);
  return (
    <div className="stack">
      <div className="filters">
        <Field label="Period"><select value={days} onChange={(e) => setDays(Number(e.target.value))}><option value={7}>Last 7 days</option><option value={30}>Last 30 days</option><option value={90}>Last 90 days</option></select></Field>
        <p className="muted small">Review regularly. Look for people opening far more records than their calls explain, emergency access, and repeated failed sign-ins. Use the Audit log tab (filter by unit) to see exactly which records.</p>
      </div>
      <Err msg={error} />
      {!data ? !error && <Loading /> : (
        <div className="tablewrap">
          <table>
            <thead><tr><th>Unit</th><th className="num">Report views</th><th className="num">Different reports</th><th className="num">Call views</th><th className="num">History searches</th><th className="num">Emergency access</th><th className="num">Prints / exports</th><th className="num">Failed sign-ins</th><th>Last activity</th></tr></thead>
            <tbody>
              {data.rows.map((r: any) => (
                <tr key={r.unit_number}><td><b>{r.unit_number}</b></td><td className="num">{r.pcr_views}</td><td className="num">{r.pcrs_seen}</td><td className="num">{r.call_views}</td><td className="num">{r.searches}</td>
                  <td className={r.emergency ? 'num errtext' : 'num'}>{r.emergency}</td><td className="num">{r.exports}</td><td className={r.failed_logins >= 5 ? 'num errtext' : 'num'}>{r.failed_logins}</td><td>{fmtDateTime(r.last_activity)}</td></tr>
              ))}
              {!data.rows.length && <tr><td colSpan={9} className="muted">No activity in this period.</td></tr>}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function Emergency() {
  const { data, error, reload } = useLoad(() => get('/api/privacy/emergency'), []);
  const [notes, setNotes] = useState<Record<number, string>>({});
  const act = useAction();
  if (!data) return error ? <Err msg={error} /> : <Loading />;
  return (
    <div className="stack">
      <p className="muted small">Every use of emergency access must be reviewed by someone other than the person who used it. Record whether the access was appropriate.</p>
      <Err msg={act.error} />
      {data.rows.map((r: any) => (
        <section className={r.reviewed_at ? 'card' : 'card warn'} key={r.id}>
          <p><b>{r.unit_number}</b> {r.name} · {fmtDateTime(r.at)} · {r.entity === 'pcr' ? 'patient care report' : 'call record'} for call #{r.call_number ?? '?'}</p>
          <p>Reason given: “{r.reason}”</p>
          {r.reviewed_at ? <p className="muted">Reviewed by {r.reviewer} on {fmtDateTime(r.reviewed_at)}: {r.review_note}</p> : (
            <form className="row" onSubmit={(e) => { e.preventDefault(); act.run(async () => { await post(`/api/privacy/emergency/${r.id}/review`, { note: notes[r.id] ?? '' }); await reload(); }); }}>
              <input value={notes[r.id] ?? ''} onChange={(e) => setNotes({ ...notes, [r.id]: e.target.value })} placeholder="Your finding (e.g. confirmed with ER; appropriate)" required aria-label="Review finding" />
              <button className="primary" disabled={act.busy}>Mark reviewed</button>
            </form>
          )}
        </section>
      ))}
      {!data.rows.length && <div className="empty">Emergency access has never been used.</div>}
    </div>
  );
}

function DisclosureLog() {
  const { data, error } = useLoad(() => get('/api/privacy/disclosures'), []);
  if (!data) return error ? <Err msg={error} /> : <Loading />;
  return (
    <div className="stack">
      <p className="muted small">To record a disclosure, open the patient care report and use “Record a disclosure”. Entries cannot be edited or deleted.</p>
      <div className="tablewrap">
        <table>
          <thead><tr><th>Disclosed</th><th>Call #</th><th>Purpose</th><th>Released to</th><th>What</th><th>Recorded by</th></tr></thead>
          <tbody>
            {data.rows.map((r: any) => <tr key={r.id}><td>{fmtDate(r.disclosed_on)}</td><td><Link to={`/pcrs/${r.pcr_id}`}>{r.call_number}</Link></td><td>{r.purpose}</td><td>{r.recipient}{r.recipient_address && <><br /><span className="muted small">{r.recipient_address}</span></>}</td><td>{r.description}</td><td>{r.recorded_by} · {fmtDate(r.recorded_at)}</td></tr>)}
            {!data.rows.length && <tr><td colSpan={6} className="muted">No disclosures recorded.</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function IncidentEdit({ inc, onClose }: { inc: any; onClose: () => void }) {
  const [f, setF] = useState({ status: inc.status, severity: inc.severity, breach: inc.breach === null ? '' : String(inc.breach), resolution: inc.resolution });
  const act = useAction();
  const set = (k: string) => (e: any) => setF({ ...f, [k]: e.target.value });
  return (
    <Modal title={inc.title} onClose={onClose} wide>
      <form className="grid" onSubmit={(e) => { e.preventDefault(); act.run(async () => { await api('PATCH', `/api/privacy/incidents/${inc.id}`, { ...f, breach: f.breach === '' ? null : f.breach === 'true' }); onClose(); }); }}>
        <p className="wide">Reported by <b>{inc.reporter}</b> on {fmtDateTime(inc.opened_at)}</p>
        <p className="wide notes">{inc.details}</p>
        <Err msg={act.error} />
        <Field label="Status"><select value={f.status} onChange={set('status')}><option value="open">Open</option><option value="investigating">Investigating</option><option value="closed">Closed</option></select></Field>
        <Field label="Severity"><select value={f.severity} onChange={set('severity')}><option value="low">Low</option><option value="medium">Medium</option><option value="high">High</option></select></Field>
        <Field label="Was patient information breached?" hint="Decide after a risk assessment. A breach may require notifying patients and HHS - consult counsel.">
          <select value={f.breach} onChange={set('breach')}><option value="">Not yet determined</option><option value="false">No</option><option value="true">Yes - breach</option></select>
        </Field>
        <Field label="Investigation, actions taken and resolution" wide><textarea rows={5} value={f.resolution} onChange={set('resolution')} /></Field>
        <div className="actions wide"><button type="button" className="ghost" onClick={onClose}>Cancel</button><button className="primary" disabled={act.busy}>Save</button></div>
      </form>
    </Modal>
  );
}

function Incidents() {
  const { data, error, reload } = useLoad(() => get('/api/privacy/incidents'), []);
  const [edit, setEdit] = useState<any>();
  if (!data) return error ? <Err msg={error} /> : <Loading />;
  return (
    <div className="stack">
      <p className="muted small">Anyone can report a problem from their Account page. Closed incidents stay on file.</p>
      <div className="tablewrap">
        <table>
          <thead><tr><th>Opened</th><th>What</th><th>Reported by</th><th>Severity</th><th>Status</th><th>Breach?</th><th /></tr></thead>
          <tbody>
            {data.rows.map((r: any) => <tr key={r.id} className={r.status === 'closed' ? 'inactive' : ''}><td>{fmtDateTime(r.opened_at)}</td><td><b>{r.title}</b></td><td>{r.reporter}</td><td>{r.severity}</td><td>{r.status}</td>
              <td className={r.breach ? 'errtext' : ''}>{r.breach === null ? 'Undetermined' : r.breach ? 'Yes' : 'No'}</td><td><button className="small" onClick={() => setEdit(r)}>Open</button></td></tr>)}
            {!data.rows.length && <tr><td colSpan={7} className="muted">No incidents reported.</td></tr>}
          </tbody>
        </table>
      </div>
      {edit && <IncidentEdit inc={edit} onClose={() => { setEdit(undefined); reload(); }} />}
    </div>
  );
}

const TABS = { workforce: 'Workforce', access: 'Access review', emergency: 'Emergency access', disclosures: 'Disclosures', incidents: 'Incidents', audit: 'Audit log' };
export function Privacy() {
  const [tab, setTab] = useState<keyof typeof TABS>('workforce');
  return (
    <div className="stack">
      <div className="bar">
        <h1>Privacy &amp; security</h1>
        <div className="tabs">{(Object.keys(TABS) as (keyof typeof TABS)[]).map((t) => <button key={t} className={tab === t ? 'on' : ''} onClick={() => setTab(t)}>{TABS[t]}</button>)}</div>
      </div>
      {tab === 'workforce' ? <Workforce /> : tab === 'access' ? <AccessReport /> : tab === 'emergency' ? <Emergency /> : tab === 'disclosures' ? <DisclosureLog /> : tab === 'incidents' ? <Incidents /> : <Audit />}
    </div>
  );
}
