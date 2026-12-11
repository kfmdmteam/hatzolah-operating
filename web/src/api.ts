let csrf = '';
export const setCsrf = (t: string) => { csrf = t; };

export class ApiError extends Error {
  status: number;
  code: string;
  constructor(status: number, message: string, code: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export async function api<T = any>(method: string, url: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      credentials: 'same-origin',
      headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(method !== 'GET' ? { 'x-csrf-token': csrf } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiError(0, 'Cannot reach the server. Check your connection and try again.', 'network');
  }
  if (res.ok) return res.json();
  const j = await res.json().catch(() => ({}));
  const err = new ApiError(res.status, j.error ?? `Request failed (${res.status})`, j.code ?? 'error');
  // Session ended or a password change became mandatory: let the app shell react.
  if ((res.status === 401 && err.code === 'unauthenticated') || /^(password_change|policy_ack|totp_setup)_required$/.test(err.code))
    window.dispatchEvent(new CustomEvent('ems:auth', { detail: err.code }));
  throw err;
}

export const get = <T = any>(url: string) => api<T>('GET', url);
export const post = <T = any>(url: string, body: unknown = {}) => api<T>('POST', url, body);
