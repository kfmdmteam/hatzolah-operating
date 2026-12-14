// Web Crypto only, so the same code runs in Convex queries, mutations and actions.
import { PBKDF2_ITERATIONS } from "./limits";

type Bytes = Uint8Array<ArrayBuffer>;
const enc = new TextEncoder(), dec = new TextDecoder();
const b64u = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64 = (s: string): Bytes => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
export const randomBytes = (n: number): Bytes => crypto.getRandomValues(new Uint8Array(n));

// DATA_KEYS = "k2:<base64 32 bytes>,k1:<...>"; the first key encrypts, all listed keys decrypt (rotation).
function keyring(): { primary: string; keys: Map<string, Bytes> } {
  const raw = process.env.DATA_KEYS;
  if (!raw) throw new Error('DATA_KEYS is not set on this deployment (see README: "Encryption keys")');
  const keys = new Map<string, Bytes>();
  for (const part of raw.split(',')) {
    const [id, b64] = part.trim().split(':');
    const key = unb64(b64 ?? '');
    if (!/^[a-z0-9]{1,8}$/.test(id ?? '') || key.length !== 32) throw new Error('DATA_KEYS entries must look like "k1:<base64 of 32 random bytes>"');
    keys.set(id, key);
  }
  return { primary: [...keys.keys()][0], keys };
}
export const primaryKeyId = () => keyring().primary;
const aesKey = (raw: Bytes) => crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);

/** AES-256-GCM. `aad` binds the ciphertext to its record so blobs cannot be moved between records. Format: v1.<key>.<iv>.<ct+tag> */
export async function encrypt(plain: string, aad: string): Promise<string> {
  const { primary, keys } = keyring();
  const iv = randomBytes(12);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(aad) }, await aesKey(keys.get(primary)!), enc.encode(plain));
  return ['v1', primary, b64u(iv), b64u(new Uint8Array(ct))].join('.');
}
export async function decrypt(blob: string, aad: string): Promise<string> {
  const [ver, keyId, iv, ct] = blob.split('.');
  const key = keyring().keys.get(keyId);
  if (ver !== 'v1' || !key) throw new Error('Unknown encryption key or format');
  return dec.decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(iv), additionalData: enc.encode(aad) }, await aesKey(key), unb64(ct)));
}
export const encryptJson = (value: unknown, aad: string) => encrypt(JSON.stringify(value), aad);
export const decryptJson = async <T = any>(blob: string, aad: string): Promise<T> => JSON.parse(await decrypt(blob, aad));

export const sha256Hex = async (s: string) => hex(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(s))));
export const randomToken = (bytes = 32) => b64u(randomBytes(bytes));

function constantTimeEqual(a: Uint8Array, b: Uint8Array) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
}

// ---- Passwords: PBKDF2-HMAC-SHA256. Slow on purpose - call from actions only, never from queries or mutations.
async function pbkdf2(pw: string, salt: Bytes, iterations: number) {
  const k = await crypto.subtle.importKey('raw', enc.encode(pw.normalize('NFKC')), 'PBKDF2', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, k, 256));
}
export async function hashPassword(pw: string): Promise<string> {
  const salt = randomBytes(16);
  return `pbkdf2$${PBKDF2_ITERATIONS}$${b64u(salt)}$${b64u(await pbkdf2(pw, salt, PBKDF2_ITERATIONS))}`;
}
export async function verifyPassword(pw: string, stored: string): Promise<boolean> {
  const [alg, iter, salt, hash] = stored.split('$');
  if (alg !== 'pbkdf2') return false;
  return constantTimeEqual(await pbkdf2(pw, unb64(salt), Number(iter)), unb64(hash));
}

export function tempPassword(): string {
  const abc = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 54 unambiguous characters
  const out: string[] = [];
  while (out.length < 16) for (const b of randomBytes(24)) if (b < 216 && out.length < 16) out.push(abc[b % 54]); // 216 = 4*54: no modulo bias
  return out.join('').replace(/(.{4})(?=.)/g, '$1-');
}

// ---- TOTP (RFC 6238: HMAC-SHA1, 6 digits, 30 s)
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export function newTotpSecret(): string {
  let bits = '';
  for (const b of randomBytes(20)) bits += b.toString(2).padStart(8, '0');
  return bits.match(/.{5}/g)!.map((c) => B32[parseInt(c, 2)]).join('');
}
function unbase32(s: string): Bytes {
  let bits = '';
  for (const ch of s.toUpperCase()) {
    const i = B32.indexOf(ch);
    if (i < 0) throw new Error('bad base32');
    bits += i.toString(2).padStart(5, '0');
  }
  return Uint8Array.from((bits.match(/.{8}/g) ?? []).map((b) => parseInt(b, 2)));
}
export async function totpAt(secret: string, step: number): Promise<string> {
  const msg = new Uint8Array(8);
  new DataView(msg.buffer).setUint32(4, step); // steps fit in 32 bits until the year 6053
  const key = await crypto.subtle.importKey('raw', unbase32(secret), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const h = new Uint8Array(await crypto.subtle.sign('HMAC', key, msg));
  const o = h[19] & 0xf;
  const n = ((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 1_000_000).padStart(6, '0');
}
/** Returns the matched time step (so a code cannot be replayed) or 0 if the code is wrong. */
export async function verifyTotp(secret: string, code: string, afterStep: number, now: number): Promise<number> {
  const cur = Math.floor(now / 30_000), got = enc.encode(code.trim().padStart(6, '0').slice(0, 6));
  for (const step of [cur, cur - 1, cur + 1]) {
    if (step <= afterStep) continue;
    if (constantTimeEqual(enc.encode(await totpAt(secret, step)), got)) return step;
  }
  return 0;
}
