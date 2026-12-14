import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ConvexProvider } from 'convex/react';
import { BrowserRouter, NavLink, Navigate, Route, Routes } from 'react-router-dom';
import { api, convex, login, mut, setToken, useConnection, useQ, useToken } from './api.ts';
import { POLICY_TEXT } from '../../shared.ts';
import { Account, PasswordForm, TwoStep } from './pages/Account.tsx';
import { Fleet } from './pages/Fleet.tsx';
import { Privacy } from './pages/Privacy.tsx';
import { Training } from './pages/Training.tsx';
import { Admin } from './pages/Admin.tsx';
import { Board } from './pages/Board.tsx';
import { CallPage } from './pages/CallPage.tsx';
import { History } from './pages/History.tsx';
import { PcrEdit } from './pages/PcrEdit.tsx';
import { PcrList } from './pages/PcrList.tsx';
import { Reports } from './pages/Reports.tsx';
import './styles.css';
import { AuthCtx, Err, Field, fmtDateTime, fmtTime, has, isReviewer, seesCalls, useAction, type Me } from './ui.tsx';

type Session = { me: Me; org: string; idleMinutes: number };

function PolicyGate({ onDone }: { onDone: () => unknown }) {
  const [name, setName] = useState('');
  const act = useAction();
  return (
    <form className="stack" onSubmit={(e) => { e.preventDefault(); act.run(async () => { await mut(api.auth.policyAck, { name }); await onDone(); }); }}>
      <ol className="policy">{POLICY_TEXT.map((t) => <li key={t}>{t}</li>)}</ol>
      <Err msg={act.error} />
      <Field label="Type your full name to sign"><input value={name} onChange={(e) => setName(e.target.value)} required minLength={3} autoComplete="name" /></Field>
      <button className="primary" disabled={act.busy}>I agree</button>
    </form>
  );
}

function Login({ onDone, notice }: { onDone: (s: { token: string; lastLogin: number | null }) => void; notice: string }) {
  const [unit, setUnit] = useState(''), [password, setPassword] = useState(''), [totp, setTotp] = useState('');
  const [needTotp, setNeedTotp] = useState(false);
  const act = useAction();
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    act.run(async () => {
      try {
        onDone(await login({ unit, password, totp: needTotp ? totp : undefined }));
      } catch (err: any) {
        if (err.code === 'totp_required') { setNeedTotp(true); return; }
        throw err;
      }
    });
  };
  return (
    <main className="login">
      <form className="card" onSubmit={submit}>
        <h1><span className="star" aria-hidden>✚</span> EMS sign in</h1>
        {notice && !act.error && <div className="alert">{notice}</div>}
        <Err msg={act.error} />
        <Field label="Unit number"><input value={unit} onChange={(e) => setUnit(e.target.value)} autoFocus autoCapitalize="characters" autoComplete="username" required /></Field>
        <Field label="Password"><input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" required /></Field>
        {needTotp && (
          <Field label="Authenticator code" hint="6-digit code from your authenticator app">
            <input value={totp} onChange={(e) => setTotp(e.target.value)} inputMode="numeric" autoComplete="one-time-code" autoFocus required />
          </Field>
        )}
        <button className="primary big" disabled={act.busy}>{act.busy ? 'Signing in…' : 'Sign in'}</button>
        <p className="muted small">Authorized members only. Access to patient information is logged.</p>
      </form>
    </main>
  );
}

// Link health is always visible: a silent, stale board is the most dangerous failure this app can have.
function LinkBanner() {
  const link = useConnection();
  if (link.ok) return null;
  return (
    <div className="linkdown" role="alert">
      NO CONNECTION — this screen is NOT live. Last confirmed {fmtTime(link.since)} ({Math.round((Date.now() - link.since) / 1000)} s ago). Use the radio. Anything you tap is sent when the connection returns.
    </div>
  );
}

function App() {
  const token = useToken();
  const [notice, setNotice] = useState('');
  const [lastLogin, setLastLogin] = useState<number | null | undefined>();
  const who = useQ(api.auth.me, token ? {} : 'skip');
  const session = who.data as Session | undefined;

  useEffect(() => {
    const on = (e: Event) => {
      if ((e as CustomEvent).detail !== 'unauthenticated') return; // gates are handled by the live "me" query
      if (token) { setNotice('You were signed out. Please sign in again.'); setToken(''); }
    };
    window.addEventListener('ems:auth', on);
    return () => window.removeEventListener('ems:auth', on);
  }, [token]);
  useEffect(() => { if (session) document.title = `${session.org} EMS`; }, [session?.org]);

  // Session heartbeat only while a person is actually using this tab; an unattended screen times out.
  const signedIn = !!session;
  useEffect(() => {
    if (!signedIn) return;
    let active = Date.now();
    const touch = () => { active = Date.now(); };
    for (const ev of ['pointerdown', 'keydown', 'touchstart']) window.addEventListener(ev, touch, { passive: true });
    const keep = setInterval(() => { if (Date.now() - active < 5 * 60_000) mut(api.auth.touch).catch(() => {}); }, 60_000);
    return () => { clearInterval(keep); for (const ev of ['pointerdown', 'keydown', 'touchstart']) window.removeEventListener(ev, touch); };
  }, [signedIn]);

  if (!token) return <><LinkBanner /><Login onDone={(s) => { setNotice(''); setLastLogin(s.lastLogin); setToken(s.token); }} notice={notice} /></>;
  if (!session) return <><LinkBanner /><div className="muted pad">{who.error || 'Loading…'}</div></>;
  const { me, org } = session;
  const reload = async () => {};
  const signOut = () => mut(api.auth.logout).catch(() => {}).finally(() => setToken(''));

  if (me.gate)
    return (
      <main className="login">
        <LinkBanner />
        <div className={me.gate === 'policy_ack' ? 'card widecard' : 'card'}>
          {me.gate === 'password_change' ? (
            <>
              <h1>Choose a new password</h1>
              <p className="muted">You signed in with a temporary password. Set your own before continuing.</p>
              <PasswordForm onDone={reload} />
            </>
          ) : me.gate === 'policy_ack' ? (
            <>
              <h1>Confidentiality agreement</h1>
              <p className="muted">Everyone with access to {org}'s system agrees to the following.</p>
              <PolicyGate onDone={reload} />
            </>
          ) : (
            <AuthCtx.Provider value={{ me, org, reload }}>
              <h1>Set up two-step verification</h1>
              <p className="muted">Your role can open patient records, so a second sign-in step is required.</p>
              <TwoStep />
            </AuthCtx.Provider>
          )}
          <button className="ghost" onClick={signOut}>Sign out</button>
        </div>
      </main>
    );
  const home = seesCalls(me) ? <Board /> : <Navigate to={has(me, 'board') ? '/stats' : has(me, 'service') ? '/fleet' : has(me, 'privacy') ? '/privacy' : '/account'} />;
  const stats = isReviewer(me) || has(me, 'board', 'privacy');
  const privacy = has(me, 'admin', 'privacy');

  return (
    <AuthCtx.Provider value={{ me, org, reload }}>
      <LinkBanner />
      <header className="top">
        <strong className="brand"><span className="star" aria-hidden>✚</span> {org}</strong>
        <nav>
          {seesCalls(me) && <NavLink to="/" end>Board</NavLink>}
          {seesCalls(me) && <NavLink to="/calls">Calls</NavLink>}
          {has(me, 'member', 'supervisor', 'admin') && <NavLink to="/pcrs">Patient reports</NavLink>}
          <NavLink to="/fleet">Fleet &amp; stock</NavLink>
          <NavLink to="/training">Training</NavLink>
          {stats && <NavLink to="/stats">Statistics</NavLink>}
          {privacy && <NavLink to="/privacy">Privacy</NavLink>}
          {has(me, 'admin') && <NavLink to="/admin">Admin</NavLink>}
        </nav>
        <NavLink to="/account" className="who">{me.unit_number}</NavLink>
        <button className="ghost" onClick={signOut}>Sign out</button>
      </header>
      <main className="page">
        {lastLogin !== undefined && (
          <div className="alert notice">
            {lastLogin ? `Your previous sign-in was ${fmtDateTime(lastLogin)}.` : 'This is your first sign-in.'} If that is not right, tell the privacy officer.
            <button className="ghost small" onClick={() => setLastLogin(undefined)} aria-label="Dismiss">✕</button>
          </div>
        )}
        <Routes>
          <Route path="/" element={home} />
          <Route path="/calls" element={<History />} />
          <Route path="/calls/:id" element={<CallPage />} />
          <Route path="/pcrs" element={<PcrList />} />
          <Route path="/pcrs/:id" element={<PcrEdit />} />
          <Route path="/fleet" element={<Fleet />} />
          <Route path="/training" element={<Training />} />
          <Route path="/stats" element={stats ? <Reports /> : <Navigate to="/" />} />
          <Route path="/privacy" element={privacy ? <Privacy /> : <Navigate to="/" />} />
          <Route path="/admin" element={has(me, 'admin') ? <Admin /> : <Navigate to="/" />} />
          <Route path="/account" element={<Account />} />
          <Route path="*" element={<Navigate to="/" />} />
        </Routes>
      </main>
    </AuthCtx.Provider>
  );
}

createRoot(document.getElementById('root')!).render(<StrictMode><ConvexProvider client={convex}><BrowserRouter><App /></BrowserRouter></ConvexProvider></StrictMode>);
