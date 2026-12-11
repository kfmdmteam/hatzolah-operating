import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { STATUS_LABEL } from '../../shared.ts';

export type Me = {
  id: string; unit_number: string; first_name: string; last_name: string; role: 'admin' | 'supervisor' | 'dispatcher' | 'member';
  cert_level: string; must_change_password: boolean; totp_enabled: boolean; on_duty: boolean;
};
export const AuthCtx = createContext<{ me: Me; org: string; reload: () => Promise<void> }>(null as any);
export const useAuth = () => useContext(AuthCtx);
export const isStaff = (me: Me) => me.role !== 'member';
export const isReviewer = (me: Me) => me.role === 'admin' || me.role === 'supervisor';

/** Load data, and reload whenever the server announces a change on one of `topics`. */
export function useLoad<T>(fn: () => Promise<T>, deps: unknown[], topics: string[] = []) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState('');
  const seq = useRef(0);
  const reload = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const d = await fn();
      if (mine === seq.current) { setData(d); setError(''); }
    } catch (e: any) {
      if (mine === seq.current) setError(e.message);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  useEffect(() => { reload(); }, [reload]);
  useEffect(() => {
    if (!topics.length) return;
    const on = (e: Event) => {
      const t = (e as CustomEvent).detail;
      if (t === 'resync' || topics.includes(t)) reload();
    };
    window.addEventListener('ems:live', on);
    return () => window.removeEventListener('ems:live', on);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reload, topics.join()]);
  return { data, error, reload };
}

export function useNow(ms = 1000) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

/** Wraps an action with busy + error state so every button reports failures. */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true); setError('');
    try { await fn(); return true; } catch (e: any) { setError(e.message); return false; } finally { setBusy(false); }
  };
  return { busy, error, run, setError };
}

export const Err = ({ msg }: { msg?: string }) => (msg ? <div className="alert error" role="alert">{msg}</div> : null);
export const Loading = () => <div className="muted pad">Loading…</div>;

export function Field({ label, children, wide, hint }: { label: string; children: ReactNode; wide?: boolean; hint?: string }) {
  return (
    <label className={wide ? 'field wide' : 'field'}>
      <span>{label}</span>
      {children}
      {hint && <small className="muted">{hint}</small>}
    </label>
  );
}

export function Modal({ title, onClose, children, wide }: { title: string; onClose: () => void; children: ReactNode; wide?: boolean }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [onClose]);
  return (
    <div className="overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className={wide ? 'modal wide' : 'modal'} role="dialog" aria-modal="true" aria-label={title}>
        <header><h2>{title}</h2><button className="ghost" onClick={onClose} aria-label="Close">✕</button></header>
        {children}
      </div>
    </div>
  );
}

export const Status = ({ s }: { s: string }) => <span className={`chip st-${s}`}>{STATUS_LABEL[s] ?? s}</span>;
export const Priority = ({ p }: { p: number }) => <span className={`chip p${p}`}>P{p}</span>;

const tf = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', hour12: false });
const df = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
export const fmtTime = (t?: string | null) => (t ? tf.format(new Date(t)) : '—');
export const fmtDate = (t?: string | null) => (t ? df.format(new Date(t.length === 10 ? `${t}T12:00:00` : t)) : '—');
export const fmtDateTime = (t?: string | null) => (t ? `${fmtDate(t)} ${fmtTime(t)}` : '—');
export function fmtDur(secs?: number | null) {
  if (secs === null || secs === undefined || !Number.isFinite(secs)) return '—';
  const s = Math.max(0, Math.round(secs));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return h ? `${h}h ${String(m).padStart(2, '0')}m` : `${m}:${String(s % 60).padStart(2, '0')}`;
}
export const today = () => new Date().toLocaleDateString('en-CA');
export const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toLocaleDateString('en-CA');
