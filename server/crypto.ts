import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { config } from './config.ts';

// ---- Field encryption (AES-256-GCM). Format: v1.<keyId>.<iv>.<ciphertext>.<tag>
export function encrypt(plain: string, aad = ''): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', config.dataKeys.get(config.primaryKeyId)!, iv);
  c.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return ['v1', config.primaryKeyId, iv.toString('base64url'), ct.toString('base64url'), c.getAuthTag().toString('base64url')].join('.');
}

export function decrypt(blob: string, aad = ''): string {
  const [v, keyId, iv, ct, tag] = blob.split('.');
  const key = config.dataKeys.get(keyId);
  if (v !== 'v1' || !key) throw new Error('Unknown encryption key or format');
  const d = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
  d.setAAD(Buffer.from(aad));
  d.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([d.update(Buffer.from(ct, 'base64url')), d.final()]).toString('utf8');
}

// aad binds a ciphertext to its row so blobs cannot be swapped between records.
export const encryptJson = (v: unknown, aad = '') => encrypt(JSON.stringify(v), aad);
export const decryptJson = <T = any>(blob: string, aad = ''): T => JSON.parse(decrypt(blob, aad));

// ---- Passwords (scrypt)
const N = 1 << 15, R = 8, P = 1, KEYLEN = 32;
const scryptAsync = (pw: string, salt: Buffer, n: number, r: number, p: number) =>
  new Promise<Buffer>((res, rej) =>
    scrypt(pw.normalize('NFKC'), salt, KEYLEN, { N: n, r, p, maxmem: 256 * n * r }, (e, k) => (e ? rej(e) : res(k))));

export async function hashPassword(pw: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scryptAsync(pw, salt, N, R, P);
  return `scrypt$${N}$${R}$${P}$${salt.toString('base64')}$${key.toString('base64')}`;
}

export async function verifyPassword(pw: string, stored: string): Promise<boolean> {
  const [alg, n, r, p, salt, hash] = stored.split('$');
  if (alg !== 'scrypt') return false;
  const want = Buffer.from(hash, 'base64');
  const got = await scryptAsync(pw, Buffer.from(salt, 'base64'), +n, +r, +p);
  return want.length === got.length && timingSafeEqual(want, got);
}

export const randomToken = (bytes = 32) => randomBytes(bytes).toString('base64url');
export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

export function tempPassword(): string {
  // 16 chars from an unambiguous alphabet, grouped for reading over the phone (~80 bits).
  const abc = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const out: string[] = [];
  while (out.length < 16) {
    const b = randomBytes(1)[0];
    if (b < 216) out.push(abc[b % 54]); // 216 = 4*54, avoids modulo bias
  }
  return out.join('').replace(/(.{4})(?=.)/g, '$1-');
}

// ---- TOTP (RFC 6238, SHA-1, 6 digits, 30s)
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export function base32(buf: Buffer): string {
  let bits = '';
  for (const b of buf) bits += b.toString(2).padStart(8, '0');
  return bits.match(/.{1,5}/g)!.map((c) => B32[parseInt(c.padEnd(5, '0'), 2)]).join('');
}
function unbase32(s: string): Buffer {
  let bits = '';
  for (const ch of s.replace(/=+$/, '').toUpperCase()) {
    const i = B32.indexOf(ch);
    if (i < 0) throw new Error('bad base32');
    bits += i.toString(2).padStart(5, '0');
  }
  return Buffer.from((bits.match(/.{8}/g) ?? []).map((b) => parseInt(b, 2)));
}
export const newTotpSecret = () => base32(randomBytes(20));

export function totpAt(secret: string, step: number): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(step));
  const h = createHmac('sha1', unbase32(secret)).update(msg).digest();
  const o = h[h.length - 1] & 0xf;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

/** Returns the matched time step (for replay protection) or 0 if the code is wrong. */
export function verifyTotp(secret: string, code: string, afterStep = 0, now = Date.now()): number {
  const cur = Math.floor(now / 30_000);
  for (const step of [cur, cur - 1, cur + 1]) {
    if (step <= afterStep) continue;
    const want = Buffer.from(totpAt(secret, step));
    const got = Buffer.from(code.padStart(6, '0').slice(0, 6));
    if (want.length === got.length && timingSafeEqual(want, got)) return step;
  }
  return 0;
}
