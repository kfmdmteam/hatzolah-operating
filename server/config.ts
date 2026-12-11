import { readFileSync, existsSync } from 'node:fs';

// Minimal .env loader (no dependency); real environment always wins.
const envFile = new URL('../.env', import.meta.url);
if (existsSync(envFile)) {
  for (const line of readFileSync(envFile, 'utf8').split('\n')) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
}

function need(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required environment variable ${name} (see .env.example)`);
  return v;
}
const int = (name: string, def: number) => {
  const n = Number(process.env[name] ?? def);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a positive number`);
  return n;
};

const production = process.env.NODE_ENV === 'production';
const orgTz = process.env.ORG_TZ ?? 'America/New_York';
if (!/^[A-Za-z0-9_+\-/]+$/.test(orgTz)) throw new Error('ORG_TZ must be an IANA time zone name such as America/New_York');

// DATA_KEYS: comma-separated "<id>:<base64 32-byte key>". The first is used for
// new writes; the rest stay available for decrypting older rows (key rotation).
const dataKeys = new Map<string, Buffer>();
for (const part of need('DATA_KEYS').split(',')) {
  const [id, b64] = part.trim().split(':');
  const key = Buffer.from(b64 ?? '', 'base64');
  if (!/^[a-z0-9]{1,8}$/.test(id ?? '') || key.length !== 32)
    throw new Error('DATA_KEYS entries must look like "k1:<base64 of 32 random bytes>"');
  dataKeys.set(id, key);
}

export const config = {
  production,
  port: int('PORT', 3000),
  host: process.env.HOST ?? (production ? '0.0.0.0' : '127.0.0.1'),
  databaseUrl: need('DATABASE_URL'),
  dataKeys,
  primaryKeyId: [...dataKeys.keys()][0],
  orgName: process.env.ORG_NAME ?? 'Hatzolah',
  orgTz,
  sessionIdleMin: int('SESSION_IDLE_MIN', 30),
  sessionMaxHours: int('SESSION_MAX_HOURS', 12),
  cookieSecure: process.env.COOKIE_SECURE ? process.env.COOKIE_SECURE === 'true' : production,
  trustProxy: process.env.TRUST_PROXY === 'true',
  // Web Push (phone alerts). Generate with `npm run vapid`. Alerts are off until both keys are set.
  vapid: process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY
    ? { publicKey: process.env.VAPID_PUBLIC_KEY, privateKey: process.env.VAPID_PRIVATE_KEY, subject: process.env.VAPID_SUBJECT ?? 'mailto:admin@example.org' }
    : null,
  // Roles that may not use the system until two-step verification is on. Empty string disables (not recommended).
  require2faRoles: (process.env.REQUIRE_2FA_ROLES ?? 'admin,supervisor,privacy').split(',').map((r) => r.trim()).filter(Boolean),
};
