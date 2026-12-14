import { useState } from 'react';
import { CERT_LEVELS, ROLES, ROLE_INFO, type Role } from '../../../shared.ts';
import { Credentials } from './Training.tsx';
import { api, mut, useQ } from '../api.ts';
import { Table, Err, Field, Loading, Modal, fmtDate, fmtDateTime, today, useAction } from '../ui.tsx';

function MemberForm({ member, onClose }: { member?: any; onClose: () => void }) {
  const [f, setF] = useState({
    unit_number: '', first_name: '', last_name: '', phone: '', email: '', roles: ['member'] as Role[], cert_level: 'EMT', active: true,
    ...(member ?? {}), cert_expires: member?.cert_expires ?? '', cpr_expires: member?.cpr_expires ?? '', hipaa_training_on: member?.hipaa_training_on ?? '',
  });
  const act = useAction();
  const set = (k: string) => (e: any) => setF({ ...f, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value });
  const body = () => ({
    unit_number: f.unit_number, first_name: f.first_name, last_name: f.last_name, phone: f.phone, email: f.email, roles: f.roles, hipaa_training_on: f.hipaa_training_on || undefined,
    cert_level: f.cert_level, cert_expires: f.cert_expires || undefined, cpr_expires: f.cpr_expires || undefined, active: f.active,
  });
  const save = (e: React.FormEvent) => {
    e.preventDefault();
    act.run(async () => {
      if (member) await mut(api.members.update, { id: member.id, ...body() });
      else await mut(api.members.create, body());
      onClose();
    });
  };
  const reset = (reset_totp: boolean) => {
    if (!confirm(`Sign ${member.unit_number} out everywhere${reset_totp ? ' and remove their two-step verification' : ''}?`)) return;
    act.run(async () => { await mut(api.members.resetAccess, { id: member.id, reset_totp }); onClose(); });
  };
  return (
    <Modal title={member ? `Edit ${member.unit_number}` : 'Add member'} onClose={onClose} wide>
      <form className="grid" onSubmit={save}>
        <Err msg={act.error} />
        <h2 className="wide">Member identity</h2>
        <Field label="Unit number"><input value={f.unit_number} onChange={set('unit_number')} required maxLength={20} autoFocus={!member} /></Field>
        <Field label="Phone"><input value={f.phone} onChange={set('phone')} inputMode="tel" /></Field>
        <fieldset className="wide roles">
          <legend>Roles (tick all that apply)</legend>
          {ROLES.map((r) => (
            <label key={r} className="check">
              <input type="checkbox" checked={f.roles.includes(r)} onChange={(e) => setF({ ...f, roles: e.target.checked ? [...f.roles, r] : f.roles.filter((x: Role) => x !== r) })} />
              <span><b>{ROLE_INFO[r][0]}</b> <span className="muted small">{ROLE_INFO[r][1]}</span></span>
            </label>
          ))}
        </fieldset>
        <h2 className="wide">Contact and credentials</h2>
        <Field label="First name"><input value={f.first_name} onChange={set('first_name')} required /></Field>
        <Field label="Last name"><input value={f.last_name} onChange={set('last_name')} required /></Field>
        <Field label="Email" hint="The member signs in with this address"><input type="email" value={f.email} onChange={set('email')} required /></Field>
        <Field label="Certification level"><select value={f.cert_level} onChange={set('cert_level')}>{CERT_LEVELS.map((r) => <option key={r}>{r}</option>)}</select></Field>
        <Field label="Certification expires"><input type="date" value={f.cert_expires} onChange={set('cert_expires')} /></Field>
        <Field label="CPR expires"><input type="date" value={f.cpr_expires} onChange={set('cpr_expires')} /></Field>
        <Field label="HIPAA training completed"><input type="date" value={f.hipaa_training_on} onChange={set('hipaa_training_on')} /></Field>
        <label className="check"><input type="checkbox" checked={f.active} onChange={set('active')} /> Active (can sign in)</label>
        <div className="actions wide">
          {member && <button type="button" disabled={act.busy} onClick={() => reset(false)}>Sign out everywhere</button>}
          {member?.totp_enabled && <button type="button" disabled={act.busy} onClick={() => reset(true)}>Sign out + reset two-step</button>}
          <button type="button" className="ghost" onClick={onClose}>Cancel</button>
          <button className="primary" disabled={act.busy}>{member ? 'Save' : 'Add member'}</button>
        </div>
      </form>
      {member && <><h2>Certificates</h2><Credentials memberId={member.id} manage /></>}
    </Modal>
  );
}

function Members() {
  const { data, error } = useQ(api.members.list);
  const [edit, setEdit] = useState<any>();
  if (!data) return error ? <Err msg={error} /> : <Loading />;
  const exp = (d?: string) => <span className={d && d < today() ? 'errtext' : ''}>{fmtDate(d)}</span>;
  return (
    <>
      <div className="actions"><button className="primary" onClick={() => setEdit({})}>+ Add member</button></div>
      <div className="tablewrap">
        <Table>
          <thead><tr><th>Unit</th><th>Name</th><th>Role</th><th>Level</th><th>Cert expires</th><th>CPR expires</th><th>Phone</th><th>Security</th><th /></tr></thead>
          <tbody>
            {data.members.map((m: any) => (
              <tr key={m.id} className={m.active ? '' : 'inactive'}>
                <td><b>{m.unit_number}</b></td><td>{m.first_name} {m.last_name}</td><td>{m.roles.map((r: Role) => ROLE_INFO[r][0]).join(', ')}</td><td>{m.cert_level}</td>
                <td>{exp(m.cert_expires)}</td><td>{exp(m.cpr_expires)}</td><td>{m.phone || '—'}</td>
                <td>{!m.active ? 'Inactive' : [!m.last_login_at && 'Never signed in', m.totp_enabled ? 'Two-step on' : 'No two-step'].filter(Boolean).join(' · ')}</td>
                <td><button className="small" onClick={() => setEdit(m)}>Edit</button></td>
              </tr>
            ))}
          </tbody>
        </Table>
      </div>
      {edit && <MemberForm member={edit.id ? edit : undefined} onClose={() => setEdit(undefined)} />}
    </>
  );
}

function SimpleList({ kind }: { kind: 'vehicles' | 'hospitals' }) {
  const { data, error } = useQ(api.ops.lookups);
  const [name, setName] = useState(''), [extra, setExtra] = useState('');
  const act = useAction();
  const V = kind === 'vehicles';
  if (!data) return error ? <Err msg={error} /> : <Loading />;
  const toggle = (r: any) => act.run(async () => {
    if (V) await mut(api.ops.saveVehicle, { id: r.id, call_sign: r.call_sign, kind: r.kind, station: r.station, in_service: !r.in_service });
    else await mut(api.ops.saveHospital, { id: r.id, name: r.name, code: r.code, active: !r.active });
  });
  const add = (e: React.FormEvent) => {
    e.preventDefault();
    act.run(async () => { if (V) await mut(api.ops.saveVehicle, { call_sign: name, station: extra }); else await mut(api.ops.saveHospital, { name, code: extra }); setName(''); setExtra(''); });
  };
  return (
    <div className="stack">
      <Err msg={act.error} />
      <form className="filters" onSubmit={add}>
        <Field label={V ? 'Call sign' : 'Hospital name'}><input value={name} onChange={(e) => setName(e.target.value)} required /></Field>
        <Field label={V ? 'Station' : 'Short code'}><input value={extra} onChange={(e) => setExtra(e.target.value)} /></Field>
        <button className="primary" disabled={act.busy}>Add</button>
      </form>
      <div className="tablewrap">
        <Table>
          <thead><tr><th>{V ? 'Call sign' : 'Name'}</th><th>{V ? 'Station' : 'Code'}</th><th>Status</th><th /></tr></thead>
          <tbody>
            {data[kind].map((r: any) => {
              const on = V ? r.in_service : r.active;
              return (
                <tr key={r.id} className={on ? '' : 'inactive'}>
                  <td>{V ? r.call_sign : r.name}</td><td>{(V ? r.station : r.code) || '—'}</td><td>{on ? (V ? 'In service' : 'Active') : V ? 'Out of service' : 'Hidden'}</td>
                  <td><button className="small" disabled={act.busy} onClick={() => toggle(r)}>{on ? (V ? 'Take out of service' : 'Hide') : V ? 'Return to service' : 'Show'}</button></td>
                </tr>
              );
            })}
            {!data[kind].length && <tr><td colSpan={4} className="muted">None yet.</td></tr>}
          </tbody>
        </Table>
      </div>
    </div>
  );
}

export function Audit() {
  const [unit, setUnit] = useState(''), [action, setAction] = useState('');
  const [before, setBefore] = useState<number[]>([]);
  const { data, error } = useQ(api.privacy.auditLog, { unit: unit || undefined, action: action || undefined, before: before.at(-1) });
  const seal = useQ(api.privacy.verifyAudit).data;
  return (
    <div className="stack">
      <div className="filters">
        <Field label="Unit"><input value={unit} onChange={(e) => { setBefore([]); setUnit(e.target.value); }} /></Field>
        <Field label="Action starts with"><input value={action} onChange={(e) => { setBefore([]); setAction(e.target.value); }} placeholder="pcr. / login. / call." /></Field>
      </div>
      {seal && (seal.intact
        ? <div className="alert ok">Audit trail integrity verified{seal.sealed_through ? ` through ${fmtDateTime(seal.sealed_through)}` : ' (no seals yet - the first is written within 10 minutes)'}. Entries are sealed every 10 minutes; any later change to a sealed entry is detected here.</div>
        : <div className="alert error">AUDIT TRAIL INTEGRITY CHECK FAILED. Sealed entries have been altered or removed. Treat this as a security incident.</div>)}
      <Err msg={error} />
      {!data ? !error && <Loading /> : (
        <>
          <div className="tablewrap">
            <Table>
              <thead><tr><th>When</th><th>Unit</th><th>Action</th><th>Record</th><th>Detail</th></tr></thead>
              <tbody>
                {data.rows.map((r: any) => (
                  <tr key={r.id}><td>{fmtDateTime(r.at)}</td><td>{r.unit_number ?? '—'}</td><td>{r.action}</td>
                    <td className="mono">{r.entity ? `${r.entity} ${r.entity_id?.slice(0, 8) ?? ''}` : '—'}</td>                    <td className="mono">{r.detail ?? ''}</td></tr>
                ))}
                {!data.rows.length && <tr><td colSpan={5} className="muted">No entries.</td></tr>}
              </tbody>
            </Table>
          </div>
          <div className="actions">
            <button disabled={!before.length} onClick={() => setBefore(before.slice(0, -1))}>← Newer</button>
            <button disabled={data.rows.length < 200} onClick={() => setBefore([...before, data.rows.at(-1)!.at])}>Older →</button>
          </div>
        </>
      )}
    </div>
  );
}

export function Admin() {
  const [tab, setTab] = useState<'members' | 'vehicles' | 'hospitals'>('members');
  return (
    <div className="stack">
      <div className="bar">
        <h1>Administration</h1>
        <div className="tabs" aria-label="View options">
          {(['members', 'vehicles', 'hospitals'] as const).map((t) => <button key={t} aria-pressed={tab === t} className={tab === t ? 'on' : ''} onClick={() => setTab(t)}>{{ members: 'Members', vehicles: 'Vehicles', hospitals: 'Hospitals' }[t]}</button>)}
        </div>
      </div>
      {tab === 'members' ? <Members /> : <SimpleList key={tab} kind={tab} />}
    </div>
  );
}
