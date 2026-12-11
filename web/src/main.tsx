import { StrictMode, useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, NavLink, Navigate, Route, Routes } from 'react-router-dom';
import { get, post, setCsrf } from './api.ts';
import { Account, PasswordForm } from './pages/Account.tsx';
import { Admin } from './pages/Admin.tsx';
import { Board } from './pages/Board.tsx';
import { CallPage } from './pages/CallPage.tsx';
import { History } from './pages/History.tsx';
import { PcrEdit } from './pages/PcrEdit.tsx';
import { PcrList } from './pages/PcrList.tsx';
import { Reports } from './pages/Reports.tsx';
import './styles.css';
import { AuthCtx, Err, Field, isReviewer, useAction, type Me } from './ui.tsx';

type Session = { me: Me; org: string; idleMinutes: number };

function Login({ onDone, notice }: { onDone: (s: Session & { csrf: string }) => void; notice: string }) {
  const [unit, setUnit] = useState(''), [password, setPassword] = useState(''), [totp, setTotp] = useState('');
  const [needTotp, setNeedTotp] = useState(false);
  const act = useAction();
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    act.run(async () => {
      try {
        onDone(await post('/api/auth/login', { unit, password, totp: needTotp ? totp : undefined }));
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

function App() {
  const [session, setSession] = useState<Session | null>();
  const [notice, setNotice] = useState('');
  const idle = useRef(30);

  const adopt = useCallback((s: Session & { csrf: string }) => {
    setCsrf(s.csrf);
    idle.current = s.idleMinutes;
    document.title = `${s.org} EMS`;
    setNotice('');
    setSession({ me: s.me, org: s.org, idleMinutes: s.idleMinutes });
  }, []);
  const reload = useCallback(() => get('/api/auth/me').then(adopt), [adopt]);

  useEffect(() => { reload().catch(() => setSession(null)); }, [reload]);

  useEffect(() => {
    const on = (e: Event) => {
      if ((e as CustomEvent).detail === 'password_change_required') { reload().catch(() => {}); return; }
      setSession((s) => { if (s) setNotice('You were signed out. Please sign in again.'); return null; });
    };
    window.addEventListener('ems:auth', on);
    return () => window.removeEventListener('ems:auth', on);
  }, [reload]);

  // Live updates + keep-alive while someone is actually using this tab.
  const signedIn = !!session && !session.me.must_change_password;
  useEffect(() => {
    if (!signedIn) return;
    let es: EventSource, retry: ReturnType<typeof setTimeout>, lastCheck = 0, stopped = false;
    const connect = () => {
      es = new EventSource('/api/events');
      es.onmessage = (m) => { if (m.data !== 'ping') window.dispatchEvent(new CustomEvent('ems:live', { detail: m.data })); };
      // Anything may have changed while we were not connected.
      es.onopen = () => window.dispatchEvent(new CustomEvent('ems:live', { detail: 'resync' }));
      es.onerror = () => {
        // The server ends the stream when the session ends; confirming signs us out if so.
        if (Date.now() - lastCheck > 10_000) { lastCheck = Date.now(); get('/api/auth/me').catch(() => {}); }
        // The browser retries dropped streams itself, but gives up after an HTTP error - so we retry those.
        if (es.readyState === EventSource.CLOSED && !stopped) retry = setTimeout(connect, 5000);
      };
    };
    connect();
    let active = Date.now();
    const touch = () => { active = Date.now(); };
    for (const ev of ['pointerdown', 'keydown', 'touchstart']) window.addEventListener(ev, touch, { passive: true });
    const keep = setInterval(() => {
      if (Date.now() - active < 5 * 60_000) get('/api/auth/me').catch(() => {});
    }, Math.max(1, Math.min(5, idle.current / 3)) * 60_000);
    return () => {
      stopped = true;
      clearTimeout(retry);
      es.close();
      clearInterval(keep);
      for (const ev of ['pointerdown', 'keydown', 'touchstart']) window.removeEventListener(ev, touch);
    };
  }, [signedIn]);

  if (session === undefined) return <div className="muted pad">Loading…</div>;
  if (!session) return <Login onDone={adopt} notice={notice} />;
  const { me, org } = session;
  const signOut = () => post('/api/auth/logout').catch(() => {}).finally(() => setSession(null));

  if (me.must_change_password)
    return (
      <main className="login">
        <div className="card">
          <h1>Choose a new password</h1>
          <p className="muted">You signed in with a temporary password. Set your own before continuing.</p>
          <PasswordForm onDone={reload} />
          <button className="ghost" onClick={signOut}>Sign out</button>
        </div>
      </main>
    );

  return (
    <AuthCtx.Provider value={{ me, org, reload }}>
      <header className="top">
        <strong className="brand"><span className="star" aria-hidden>✚</span> {org}</strong>
        <nav>
          <NavLink to="/" end>Board</NavLink>
          <NavLink to="/calls">Calls</NavLink>
          <NavLink to="/pcrs">Patient reports</NavLink>
          {isReviewer(me) && <NavLink to="/stats">Statistics</NavLink>}
          {me.role === 'admin' && <NavLink to="/admin">Admin</NavLink>}
        </nav>
        <NavLink to="/account" className="who">{me.unit_number}</NavLink>
        <button className="ghost" onClick={signOut}>Sign out</button>
      </header>
      <main className="page">
        <Routes>
          <Route path="/" element={<Board />} />
          <Route path="/calls" element={<History />} />
          <Route path="/calls/:id" element={<CallPage />} />
          <Route path="/pcrs" element={<PcrList />} />
          <Route path="/pcrs/:id" element={<PcrEdit />} />
          <Route path="/stats" element={isReviewer(me) ? <Reports /> : <Navigate to="/" />} />
          <Route path="/admin" element={me.role === 'admin' ? <Admin /> : <Navigate to="/" />} />
          <Route path="/account" element={<Account />} />
          <Route path="*" element={<Navigate to="/" />} />
        </Routes>
      </main>
    </AuthCtx.Provider>
  );
}

createRoot(document.getElementById('root')!).render(<StrictMode><BrowserRouter><App /></BrowserRouter></StrictMode>);
