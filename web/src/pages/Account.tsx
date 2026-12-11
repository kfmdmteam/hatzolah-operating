import { useEffect, useState } from 'react';
import { ROLE_INFO } from '../../../shared.ts';
import { api, get, post } from '../api.ts';
import { currentSubscription, disablePush, enablePush, pushBlocker } from '../push.ts';
import { Err, Field, Modal, fmtDateTime, has, useAction, useAuth, useLoad } from '../ui.tsx';

export function PasswordForm({ onDone }: { onDone: () => unknown }) {
  const [current, setCurrent] = useState(''), [next, setNext] = useState(''), [again, setAgain] = useState('');
  const [ok, setOk] = useState(false);
  const act = useAction();
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    setOk(false);
    if (next !== again) return act.setError('The two new passwords do not match');
    act.run(async () => {
      await post('/api/auth/password', { current, next });
      setCurrent(''); setNext(''); setAgain(''); setOk(true);
      await onDone();
    });
  };
  return (
    <form onSubmit={submit} className="stack">
      <Err msg={act.error} />
      {ok && <div className="alert ok">Password changed. Other devices were signed out.</div>}
      <Field label="Current password"><input type="password" value={current} onChange={(e) => setCurrent(e.target.value)} autoComplete="current-password" required /></Field>
      <Field label="New password" hint="At least 12 characters. A phrase of several words works well.">
        <input type="password" value={next} onChange={(e) => setNext(e.target.value)} autoComplete="new-password" minLength={12} required />
      </Field>
      <Field label="New password again"><input type="password" value={again} onChange={(e) => setAgain(e.target.value)} autoComplete="new-password" required /></Field>
      <button className="primary" disabled={act.busy}>Change password</button>
    </form>
  );
}

export function TwoStep() {
  const { me, reload } = useAuth();
  const [setup, setSetup] = useState<{ secret: string; uri: string }>();
  const [code, setCode] = useState(''), [password, setPassword] = useState('');
  const act = useAction();
  return (
    <div className="stack">
      <Err msg={act.error} />
      {me.totp_enabled ? (
        <form className="stack" onSubmit={(e) => { e.preventDefault(); act.run(async () => { await post('/api/auth/totp/disable', { password }); setPassword(''); await reload(); }); }}>
          <div className="alert ok">On. A code from your authenticator app is required at every sign-in.</div>
          <Field label="Password (to turn it off)"><input type="password" value={password} onChange={(e) => setPassword(e.target.value)} required /></Field>
          <button className="danger" disabled={act.busy}>Turn off two-step verification</button>
        </form>
      ) : setup ? (
        <form className="stack" onSubmit={(e) => { e.preventDefault(); act.run(async () => { await post('/api/auth/totp/enable', { code }); setSetup(undefined); setCode(''); await reload(); }); }}>
          <p>In your authenticator app (Google Authenticator, Authy, 1Password…), add an account and enter this key by hand:</p>
          <code className="secret">{setup.secret.match(/.{1,4}/g)!.join(' ')}</code>
          <p className="muted small">Or open this link on the phone that has the app: <a href={setup.uri}>add to authenticator</a></p>
          <Field label="6-digit code shown in the app"><input value={code} onChange={(e) => setCode(e.target.value)} inputMode="numeric" autoComplete="one-time-code" required /></Field>
          <button className="primary" disabled={act.busy}>Confirm and turn on</button>
        </form>
      ) : (
        <>
          <p className="muted">Adds a one-time code from your phone to every sign-in.</p>
          <button className="primary" disabled={act.busy} onClick={() => act.run(async () => setSetup(await post('/api/auth/totp/setup')))}>Set up</button>
        </>
      )}
    </div>
  );
}

export function Alerts() {
  const { data, reload } = useLoad(() => get('/api/push'), []);
  const [here, setHere] = useState<boolean>();
  const [msg, setMsg] = useState('');
  const act = useAction();
  const check = () => currentSubscription().then((s) => setHere(!!s)).catch(() => setHere(false));
  useEffect(() => { check(); }, []);
  if (!data) return null;
  const blocker = pushBlocker();
  return (
    <div className="stack">
      <Err msg={act.error} />
      {msg && <div className="alert ok">{msg}</div>}
      {!data.publicKey ? <div className="alert">Phone alerts are not switched on for this server yet. An administrator needs to add the alert keys (see README).</div>
        : here ? <div className="alert ok">This device receives call alerts with the address.</div>
        : blocker ? <div className="alert">{blocker}</div>
        : <p className="muted">Get a notification with the address and nature of every new call on this phone or computer, even when the app is closed.</p>}
      <div className="actions left">
        {data.publicKey && !here && !blocker && <button className="primary" disabled={act.busy} onClick={() => act.run(async () => { await enablePush(); await check(); await reload(); })}>Turn on alerts on this device</button>}
        {here && <button disabled={act.busy} onClick={() => act.run(async () => { const r = await post('/api/push/test'); setMsg(r.sent ? 'Test alert sent - it should appear in a few seconds.' : 'The alert could not be delivered to any device.'); })}>Send a test alert</button>}
        {here && <button disabled={act.busy} onClick={() => act.run(async () => { await disablePush(); await check(); await reload(); })}>Turn off on this device</button>}
      </div>
      <Field label="Alert me about new calls" hint={`${data.devices} device${data.devices === 1 ? '' : 's'} registered to your account.`}>
        <select value={data.alerts} disabled={act.busy} onChange={(e) => act.run(async () => { await api('PUT', '/api/push/alerts', { alerts: e.target.value }); await reload(); })}>
          <option value="all">Always</option><option value="on_duty">Only while I am marked available</option><option value="off">Never</option>
        </select>
      </Field>
    </div>
  );
}

export function IncidentForm({ onClose }: { onClose: () => void }) {
  const [title, setTitle] = useState(''), [details, setDetails] = useState('');
  const [done, setDone] = useState(false);
  const act = useAction();
  return (
    <Modal title="Report a privacy or security problem" onClose={onClose}>
      {done ? (
        <div className="stack"><div className="alert ok">Reported. The privacy officer has it and may contact you.</div><div className="actions"><button className="primary" onClick={onClose}>Close</button></div></div>
      ) : (
        <form className="stack" onSubmit={(e) => { e.preventDefault(); act.run(async () => { await post('/api/incidents', { title, details }); setDone(true); }); }}>
          <p className="muted">Lost or stolen phone, information sent to the wrong person, someone looking at records they should not, a shared password - report it even if you are not sure.</p>
          <Err msg={act.error} />
          <Field label="What happened (short)"><input value={title} onChange={(e) => setTitle(e.target.value)} required minLength={3} maxLength={160} autoFocus /></Field>
          <Field label="Details" hint="When, where, who was involved, what information."><textarea rows={5} value={details} onChange={(e) => setDetails(e.target.value)} required minLength={10} /></Field>
          <div className="actions"><button type="button" className="ghost" onClick={onClose}>Cancel</button><button className="primary" disabled={act.busy}>Send report</button></div>
        </form>
      )}
    </Modal>
  );
}

function Security() {
  const { data, error, reload } = useLoad(() => get('/api/auth/security'), []);
  const act = useAction();
  if (!data) return <Err msg={error} />;
  return (
    <div className="stack">
      <Err msg={act.error} />
      <ul className="plain">
        {data.sessions.map((s: any, i: number) => (
          <li key={i}>{s.current ? <b>This device</b> : 'Another device'} · signed in {fmtDateTime(s.created_at)} · last active {fmtDateTime(s.last_seen)}<br /><span className="muted small">{s.ip} · {s.user_agent}</span></li>
        ))}
      </ul>
      {data.sessions.length > 1 && <button disabled={act.busy} onClick={() => act.run(async () => { await post('/api/auth/sessions/revoke-others'); await reload(); })}>Sign out all other devices</button>}
      <h3>Recent sign-in activity</h3>
      <ul className="plain">
        {data.activity.map((a: any, i: number) => <li key={i} className={a.action === 'login.failed' ? 'errtext' : ''}>{fmtDateTime(a.at)} · {a.action === 'login.ok' ? 'Signed in' : 'Failed attempt'} · <span className="mono">{a.ip}</span></li>)}
      </ul>
    </div>
  );
}

export function Account() {
  const { me } = useAuth();
  const [reporting, setReporting] = useState(false);
  return (
    <div className="narrow stack">
      <h1>{me.first_name} {me.last_name} <span className="muted">· {me.unit_number}</span></h1>
      <p className="muted">{me.roles.map((r) => ROLE_INFO[r][0]).join(' · ')}</p>
      {has(me, 'member', 'dispatcher', 'supervisor', 'admin') && <section className="card"><h2>Call alerts on this device</h2><Alerts /></section>}
      <section className="card"><h2>Password</h2><PasswordForm onDone={() => {}} /></section>
      <section className="card"><h2>Two-step verification</h2><TwoStep /></section>
      <section className="card"><h2>Where you are signed in</h2><Security /></section>
      <section className="card stack">
        <h2>Privacy</h2>
        <p className="muted">Everything you open in this system is recorded. If something went wrong - or might have - report it.</p>
        <div className="actions left"><button onClick={() => setReporting(true)}>Report a privacy or security problem</button></div>
      </section>
      {reporting && <IncidentForm onClose={() => setReporting(false)} />}
    </div>
  );
}
