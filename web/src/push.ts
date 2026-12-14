import { api, convex, getToken, mut } from './api.ts';

export const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const isIos = () => /iPhone|iPad|iPod/.test(navigator.userAgent);
const installed = () => window.matchMedia('(display-mode: standalone)').matches || (navigator as any).standalone === true;

/** Plain-language reason alerts cannot be switched on here, or '' if they can. */
export function pushBlocker(): string {
  if (isIos() && !installed()) return 'On iPhone, first tap Share → "Add to Home Screen", then open the app from the home screen icon and turn alerts on there.';
  if (!pushSupported()) return 'This browser does not support alerts. Use Chrome or Edge on Android, or Safari on iPhone (added to the Home Screen).';
  if (Notification.permission === 'denied') return 'Notifications are blocked for this site. Allow them in your browser or phone settings, then try again.';
  return '';
}

const b64 = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

export async function currentSubscription() {
  if (!pushSupported()) return null;
  const reg = await navigator.serviceWorker.getRegistration();
  return (await reg?.pushManager.getSubscription()) ?? null;
}

export async function enablePush() {
  const blocker = pushBlocker();
  if (blocker) throw new Error(blocker);
  const { publicKey } = await convex.query(api.push.status, { token: getToken() });
  if (!publicKey) throw new Error('Phone alerts have not been switched on for this server yet. Ask your administrator.');
  if ((await Notification.requestPermission()) !== 'granted') throw new Error('Notifications were not allowed, so alerts stay off on this device.');
  const reg = await navigator.serviceWorker.register('/sw.js');
  await navigator.serviceWorker.ready;
  const sub = (await reg.pushManager.getSubscription()) ?? (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64(publicKey) }));
  const j = sub.toJSON();
  await mut(api.push.subscribe, { endpoint: j.endpoint!, p256dh: j.keys!.p256dh, auth: j.keys!.auth, user_agent: navigator.userAgent });
}

export async function disablePush() {
  const sub = await currentSubscription();
  if (!sub) return;
  await mut(api.push.unsubscribe, { endpoint: sub.endpoint });
  await sub.unsubscribe();
}
