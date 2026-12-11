import { useState } from 'react';
import { post } from '../api.ts';
import { Err, Field, useAction, useAuth } from '../ui.tsx';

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

export function Account() {
  const { me, reload } = useAuth();
  const [setup, setSetup] = useState<{ secret: string; uri: string }>();
  const [code, setCode] = useState(''), [password, setPassword] = useState('');
  const act = useAction();
  return (
    <div className="narrow stack">
      <h1>{me.first_name} {me.last_name} <span className="muted">· {me.unit_number} · {me.role}</span></h1>
      <section className="card">
        <h2>Password</h2>
        <PasswordForm onDone={() => {}} />
      </section>
      <section className="card stack">
        <h2>Two-step verification</h2>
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
            <p className="muted">Adds a one-time code from your phone to every sign-in. Strongly recommended for everyone who can read patient reports.</p>
            <button className="primary" disabled={act.busy} onClick={() => act.run(async () => setSetup(await post('/api/auth/totp/setup')))}>Set up</button>
          </>
        )}
      </section>
    </div>
  );
}
