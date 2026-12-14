// The only place the client talks to the backend. Queries are live subscriptions; every call carries the session token.
import { ConvexReactClient, useQueries } from "convex/react";
import { getFunctionName, type FunctionArgs, type FunctionReference, type FunctionReturnType } from "convex/server";
import { ConvexError } from "convex/values";
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../convex/_generated/api";

export { api };
export const convex = new ConvexReactClient(import.meta.env.VITE_CONVEX_URL as string);

const KEY = 'ems_session';
let token = localStorage.getItem(KEY) ?? '';
const listeners = new Set<() => void>();
export const getToken = () => token;
export function setToken(t: string) {
  token = t;
  if (t) localStorage.setItem(KEY, t); else localStorage.removeItem(KEY);
  listeners.forEach((l) => l());
}
window.addEventListener('storage', (e) => { if (e.key === KEY) { token = e.newValue ?? ''; listeners.forEach((l) => l()); } }); // sign-out in one tab signs out all
export function useToken() {
  const [t, setT] = useState(token);
  useEffect(() => { const l = () => setT(token); listeners.add(l); return () => void listeners.delete(l); }, []);
  return t;
}

export class ApiError extends Error {
  code: string;
  constructor(message: string, code: string) { super(message); this.code = code; }
}
const AUTH_CODES = /^(unauthenticated|policy_ack_required|totp_setup_required)$/;
function toError(e: unknown): ApiError {
  if (e instanceof ApiError) return e;
  const data = e instanceof ConvexError ? (e.data as any) : null;
  const err = data?.code ? new ApiError(data.message, data.code)
    : new ApiError('The server could not complete that. Nothing was changed - try again.', 'server');
  if (AUTH_CODES.test(err.code)) window.dispatchEvent(new CustomEvent('ems:auth', { detail: err.code }));
  return err;
}

type NoToken<A> = Omit<A, 'token'>;
const CONFIRM_TIMEOUT = 12_000;
// A change that the server has not confirmed is never shown as done. If the link is down the request stays queued
// and is delivered on reconnect; the person is told plainly that it is NOT yet confirmed.
function confirmed<T>(p: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new ApiError('NOT CONFIRMED by the server yet. Check the connection banner - it will be sent as soon as the connection returns. Use the radio if this is urgent.', 'timeout')), CONFIRM_TIMEOUT);
    p.then((v) => { clearTimeout(timer); resolve(v); }, (e) => { clearTimeout(timer); reject(toError(e)); });
  });
}
export const mut = <F extends FunctionReference<'mutation'>>(ref: F, args?: NoToken<FunctionArgs<F>>): Promise<FunctionReturnType<F>> =>
  confirmed(convex.mutation(ref, { ...(args as any), token } as any));
export const act = <F extends FunctionReference<'action'>>(ref: F, args?: NoToken<FunctionArgs<F>>): Promise<FunctionReturnType<F>> =>
  convex.action(ref, { ...(args as any), token } as any).catch((e) => { throw toError(e); });
// Exchanges a Clerk sign-in for the app's own session. Not routed through toError's sign-out event: there is no session yet.
export const login = (totp?: string) =>
  convex.action(api.auth.login, { totp, user_agent: navigator.userAgent }).catch((e) => {
    const d = e instanceof ConvexError ? (e.data as any) : null;
    throw new ApiError(d?.message ?? 'Could not reach the server. Check the connection and try again.', d?.code ?? 'server');
  });

/** Live query. Keeps showing the last good data if the query later fails, and says so via `error`. */
export function useQ<F extends FunctionReference<'query'>>(ref: F, args: NoToken<FunctionArgs<F>> | 'skip' = {} as any) {
  const t = useToken();
  const skip = args === 'skip' || !t;
  const key = skip ? '' : JSON.stringify(args);
  // useQueries needs a stable object: rebuild it only when the function, its arguments or the session change.
  // (`api.x.y` is a fresh proxy on every access, so the function is compared by name.)
  const name = getFunctionName(ref);
  const queries = useMemo(() => (skip ? {} : { q: { query: ref, args: { ...(args as any), token: t } } }), [name, key, t, skip]); // eslint-disable-line react-hooks/exhaustive-deps
  const res = useQueries(queries as any) as { q?: FunctionReturnType<F> | Error };
  const last = useRef<{ key: string; data: FunctionReturnType<F> | undefined }>({ key: '', data: undefined });
  if (last.current.key !== key) last.current = { key, data: undefined };
  const failed = res.q instanceof Error;
  if (!failed && res.q !== undefined) last.current.data = res.q as FunctionReturnType<F>;
  const err = failed ? toError(res.q) : null;
  return { data: last.current.data as FunctionReturnType<F> | undefined, error: err?.message ?? '', code: err?.code ?? '', reload: async () => {} };
}

/**
 * Link health, for the banner. Two independent signals: the socket's own state, and an active round-trip check
 * every 10 s. A connection that has silently died (socket still "open", nothing arriving) is caught by the second.
 * `since` is when the link was last proven good.
 */
const PING_EVERY = 10_000, PING_TIMEOUT = 6_000, PING_STALE = 25_000;
export function useConnection() {
  const [state, setState] = useState({ ok: true, since: Date.now() });
  const t = useToken();
  useEffect(() => {
    let lastGood = Date.now(), socketUp = convex.connectionState().isWebSocketConnected, stop = false;
    const publish = () => { if (!stop) setState({ ok: socketUp && Date.now() - lastGood < PING_STALE, since: lastGood }); };
    const unsub = convex.subscribeToConnectionState((s) => { socketUp = s.isWebSocketConnected; if (socketUp && !t) lastGood = Date.now(); publish(); });
    const check = () => {
      if (!t) { if (socketUp) lastGood = Date.now(); publish(); return; }
      const sent = Date.now();
      Promise.race([convex.mutation(api.auth.ping, { token: t }), new Promise((_, rej) => setTimeout(rej, PING_TIMEOUT))])
        .then(() => { lastGood = Math.max(lastGood, sent); }, () => {}).finally(publish);
    };
    check();
    const timer = setInterval(check, PING_EVERY), tick = setInterval(publish, 1000);
    return () => { stop = true; unsub(); clearInterval(timer); clearInterval(tick); };
  }, [t]);
  return state;
}
