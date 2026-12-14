import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { STATUS_LABEL, type Role } from '../../shared.ts';
import { api, mut } from './api.ts';

export type Me = {
  id: string; unit_number: string; first_name: string; last_name: string; roles: Role[]; gate: null | 'policy_ack' | 'totp_setup';
  cert_level: string; totp_enabled: boolean; on_duty: boolean;
};
export const AuthCtx = createContext<{ me: Me; org: string; reload: () => Promise<void> }>(null as any);
export const useAuth = () => useContext(AuthCtx);
export const has = (me: Me, ...roles: Role[]) => roles.some((r) => me.roles.includes(r));
export const isStaff = (me: Me) => has(me, 'admin', 'supervisor', 'dispatcher');
export const isReviewer = (me: Me) => has(me, 'admin', 'supervisor');
export const seesCalls = (me: Me) => has(me, 'admin', 'supervisor', 'dispatcher', 'member');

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
export const Loading = () => <div className="loading-layout" role="status" aria-label="Loading content" aria-busy="true"><span className="sr-only">Loading content</span><div className="skeleton skeleton-heading" /><div className="skeleton skeleton-toolbar" /><div className="skeleton-panels">{[0, 1, 2].map((i) => <div className="skeleton-panel" key={i}><div className="skeleton" /><div className="skeleton" /><div className="skeleton" /></div>)}</div></div>;

export function Table({ children, className }: { children: ReactNode; className?: string }) {
  const ref = useRef<HTMLTableElement>(null);
  useLayoutEffect(() => {
    const table = ref.current;
    if (!table) return;
    const labels = Array.from(table.querySelectorAll('thead th')).map((th) => { th.setAttribute('scope', 'col'); return th.textContent || 'Actions'; });
    table.querySelectorAll('tbody tr').forEach((tr) => Array.from(tr.children).forEach((td, i) => td.setAttribute('data-label', labels[i] || 'Actions')));
  });
  return <table ref={ref} className={className} role="table">{children}</table>;
}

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
  const dialog = useRef<HTMLDivElement>(null);
  const opener = useRef(document.activeElement as HTMLElement | null);
  const close = useRef(onClose);
  useLayoutEffect(() => { close.current = onClose; }, [onClose]);
  useEffect(() => {
    const panel = dialog.current!;
    const previous = opener.current;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const focusable = () => Array.from(panel.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href], [tabindex="0"]')).filter((el) => el.getClientRects().length > 0);
    if (!panel.contains(document.activeElement)) (focusable()[0] || panel).focus();
    const keys = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.preventDefault(); close.current(); }
      if (e.key !== 'Tab') return;
      const items = focusable(), first = items[0], last = items.at(-1);
      if (!first) { e.preventDefault(); panel.focus(); }
      else if (e.shiftKey && (document.activeElement === first || !panel.contains(document.activeElement))) { e.preventDefault(); last?.focus(); }
      else if (!e.shiftKey && (document.activeElement === last || !panel.contains(document.activeElement))) { e.preventDefault(); first.focus(); }
    };
    window.addEventListener('keydown', keys);
    return () => { window.removeEventListener('keydown', keys); document.body.style.overflow = previousOverflow; previous?.focus(); };
  }, []);
  return (
    <div className="overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div ref={dialog} className={wide ? 'modal wide' : 'modal'} role="dialog" aria-modal="true" aria-label={title} tabIndex={-1}>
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
type When = string | number | null | undefined;
export const fmtTime = (t: When) => (t ? tf.format(new Date(t)) : '—');
export const fmtDate = (t: When) => (t ? df.format(new Date(typeof t === 'string' && t.length === 10 ? `${t}T12:00:00` : t)) : '—');
export const fmtDateTime = (t: When) => (t ? `${fmtDate(t)} ${fmtTime(t)}` : '—');
export function fmtDur(secs?: number | null) {
  if (secs === null || secs === undefined || !Number.isFinite(secs)) return '—';
  const s = Math.max(0, Math.round(secs));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return h ? `${h}h ${String(m).padStart(2, '0')}m` : `${m}:${String(s % 60).padStart(2, '0')}`;
}
export const today = () => new Date().toLocaleDateString('en-CA');
export const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toLocaleDateString('en-CA');

/** Shown when a record is outside someone's normal access. Emergency access is granted at once, logged, and reviewed. */
export function Restricted({ entity, id, onGranted }: { entity: 'call' | 'pcr'; id: string; onGranted: () => void }) {
  const { me } = useAuth();
  const [reason, setReason] = useState('');
  const act = useAction();
  if (!has(me, 'member', 'dispatcher')) return <Err msg="You do not have access to this record." />;
  return (
    <form className="card stack narrow" onSubmit={(e) => { e.preventDefault(); act.run(async () => { await mut(api.privacy.requestEmergency, { entity, entity_id: id, reason }); onGranted(); }); }}>
      <h2>Restricted record</h2>
      <p>You were not on this call, so this record is not open to you. If you need it <b>right now for patient care or an urgent operational reason</b>, you can use emergency access.</p>
      <div className="alert">Emergency access lasts 60 minutes, is recorded under your name with your reason, and every use is reviewed by the privacy officer.</div>
      <Err msg={act.error} />
      <Field label="Why do you need this record?"><textarea rows={3} value={reason} onChange={(e) => setReason(e.target.value)} required minLength={15} /></Field>
      <div className="actions"><button className="danger" disabled={act.busy}>Use emergency access</button></div>
    </form>
  );
}

/**
 * Audited access to a closed call or a patient report: asks the server to open the record (which writes the audit
 * entry and issues a 15-minute grant), and renews the grant while the page stays open.
 */
export function useOpened(entity: 'call' | 'pcr', id: string | undefined) {
  const [state, setState] = useState<'opening' | 'ok' | 'restricted' | 'error'>('opening');
  const [error, setError] = useState('');
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!id) return;
    let live = true;
    const open = () => (entity === 'call' ? mut(api.calls.open, { id: id as any }) : mut(api.pcr.open, { id: id as any }))
      .then(() => { if (live) setState('ok'); }, (e) => { if (live) { setState(e.code === 'restricted' ? 'restricted' : 'error'); setError(e.message); } });
    setState('opening');
    open();
    const renew = setInterval(open, 10 * 60_000);
    return () => { live = false; clearInterval(renew); };
  }, [entity, id, tick]);
  return { state, error, retry: () => setTick((t) => t + 1) };
}
