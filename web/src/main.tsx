import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ClerkProvider, SignIn, useAuth as useClerkAuth, useClerk } from '@clerk/react';
import { useConvexAuth } from 'convex/react';
import { ConvexProviderWithClerk } from 'convex/react-clerk';
import { BrowserRouter, NavLink, Navigate, Route, Routes } from 'react-router-dom';
import { api, convex, login, mut, setToken, useConnection, useQ, useToken } from './api.ts';
import { POLICY_TEXT } from '../../shared.ts';
import { Account, TwoStep } from './pages/Account.tsx';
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
import './styles/design.css';
import './styles/responsive.css';
import './styles/cme.css';
import { Brand, ThemeControl, NavIcon } from './shell.tsx';
import { AuthCtx, Err, Loading, Field, fmtDateTime, fmtTime, has, isReviewer, seesCalls, useAction, type Me } from './ui.tsx';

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

// Clerk proves who the person is; the server then checks the roster (and the authenticator code, where two-step is on)
// and opens the app's own session. `ending` is set while a session is being closed so it is never silently reopened.
const ending = { now: false };
function Login({ onDone, notice }: { onDone: (s: { token: string; lastLogin: number | null }) => void; notice: string }) {
  const clerk = useClerk();
  const convexAuth = useConvexAuth(), { isSignedIn } = useClerkAuth();
  // Both must agree: Convex can hold a still-valid token for a moment after Clerk has signed out.
  const isAuthenticated = convexAuth.isAuthenticated && !!isSignedIn, isLoading = convexAuth.isLoading;
  const [totp, setTotp] = useState(''), [needTotp, setNeedTotp] = useState(false);
  const act = useAction();
  const exchange = (code?: string) => act.run(async () => {
    try {
      onDone(await login(code));
    } catch (err: any) {
      if (err.code === 'totp_required') { setNeedTotp(true); return; }
      if (err.code === 'unauthenticated') { await clerk.signOut(); return; }
      throw err;
    }
  });
  useEffect(() => { if (isAuthenticated && !ending.now) exchange(); }, [isAuthenticated]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!isAuthenticated)
    return (
      <main className="login">
        <div className="stack login-content">
          <div className="login-brand"><Brand /><ThemeControl /></div>
          <div className="login-intro"><h1>Ready when you are.</h1><p className="muted">Sign in to your operations workspace.</p></div>
          {notice && <div className="alert">{notice}</div>}
          {isLoading ? <Loading /> : <SignIn routing="hash" withSignUp appearance={{ elements: { cardBox: "auth-card", card: "auth-inner", formButtonPrimary: "auth-primary", formFieldInput: "auth-input", headerTitle: "auth-title", headerSubtitle: "auth-muted", footer: "auth-footer", socialButtonsBlockButton: "auth-social" } }} />}
          <p className="muted small">Authorized members only. Access to patient information is logged.</p>
        </div>
      </main>
    );
  return (
    <main className="login">
      <form className="card" onSubmit={(e) => { e.preventDefault(); exchange(needTotp ? totp : undefined); }}>
        <Brand /><h1>Verify your sign-in</h1>
        <Err msg={act.error} />
        {needTotp && (
          <Field label="Authenticator code" hint="6-digit code from your authenticator app">
            <input value={totp} onChange={(e) => setTotp(e.target.value)} inputMode="numeric" autoComplete="one-time-code" autoFocus required />
          </Field>
        )}
        {(needTotp || act.error) && <button className="primary big" disabled={act.busy}>{needTotp ? 'Continue' : 'Try again'}</button>}
        {!needTotp && !act.error && <Loading />}
        <button type="button" className="ghost" onClick={() => clerk.signOut()}>Use a different account</button>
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
  const clerk = useClerk();
  // Ending the app session always ends the Clerk sign-in too; otherwise a timed-out screen would sign itself back in.
  const endSession = async () => { ending.now = true; try { await clerk.signOut(); } catch { /* offline: the server session is already gone */ } setToken(''); ending.now = false; };
  const [notice, setNotice] = useState('');
  const [lastLogin, setLastLogin] = useState<number | null | undefined>();
  const who = useQ(api.auth.me, token ? {} : 'skip');
  const session = who.data as Session | undefined;

  useEffect(() => {
    const on = (e: Event) => {
      if ((e as CustomEvent).detail !== 'unauthenticated') return; // gates are handled by the live "me" query
      if (token) { setNotice('You were signed out. Please sign in again.'); void endSession(); }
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
  if (!session) return <><LinkBanner />{who.error ? <Err msg={who.error} /> : <Loading />}</>;
  const { me, org } = session;
  const reload = async () => {};
  const signOut = () => mut(api.auth.logout).catch(() => {}).finally(endSession);

  if (me.gate)
    return (
      <main className="login">
        <LinkBanner />
        <div className={me.gate === 'policy_ack' ? 'card widecard' : 'card'}>
          <Brand />
          <p className="eyebrow">Secure onboarding</p>
          {me.gate === 'policy_ack' ? (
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
      <a className="skip-link" href="#main-content">Skip to content</a>
      <header className="top">
        <Brand name={org} /><span className="nav-caption">Operations workspace</span>
        <nav aria-label="Main navigation">
          {seesCalls(me) && <NavLink to="/" end><NavIcon name="board" /><span>Board</span></NavLink>}
          {seesCalls(me) && <NavLink to="/calls"><NavIcon name="calls" /><span>Calls</span></NavLink>}
          {has(me, 'member', 'supervisor', 'admin') && <NavLink to="/pcrs"><NavIcon name="reports" /><span>Patient reports</span></NavLink>}
          <NavLink to="/fleet"><NavIcon name="fleet" /><span>Fleet &amp; stock</span></NavLink>
          <NavLink to="/training"><NavIcon name="training" /><span>Training &amp; CME</span></NavLink>
          {stats && <NavLink to="/stats"><NavIcon name="stats" /><span>Statistics</span></NavLink>}
          {privacy && <NavLink to="/privacy"><NavIcon name="privacy" /><span>Privacy</span></NavLink>}
          {has(me, 'admin') && <NavLink to="/admin"><NavIcon name="admin" /><span>Admin</span></NavLink>}
        </nav>
        <div className="user-area"><NavLink to="/account" className="who"><span className="avatar">{me.first_name.slice(0, 1)}{me.last_name.slice(0, 1)}</span><span>{me.first_name} {me.last_name}<small>Unit {me.unit_number} / Account</small></span></NavLink><ThemeControl /></div>
        <button className="ghost" onClick={signOut}>Sign out</button>
      </header>
      <main className="page" id="main-content" tabIndex={-1}>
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

createRoot(document.getElementById('root')!).render(<StrictMode>
    <ClerkProvider publishableKey={import.meta.env.VITE_CLERK_PUBLISHABLE_KEY as string} afterSignOutUrl="/" signInFallbackRedirectUrl="/" signUpFallbackRedirectUrl="/">
      <ConvexProviderWithClerk client={convex} useAuth={useClerkAuth}><BrowserRouter><App /></BrowserRouter></ConvexProviderWithClerk>
    </ClerkProvider>
  </StrictMode>);
