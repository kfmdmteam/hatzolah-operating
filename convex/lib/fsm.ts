// Finite state machines. Pure functions, no I/O: every status change in the system is decided here,
// so the full behaviour can be read (and exhaustively tested) in one place. Anything not listed is refused.

export const RESPONDER = ['dispatched', 'enroute', 'on_scene', 'transporting', 'at_hospital', 'cleared'] as const;
export type ResponderStatus = (typeof RESPONDER)[number];
export const CALL = ['pending', 'dispatched', 'enroute', 'on_scene', 'transporting', 'at_hospital', 'closed', 'cancelled'] as const;
export type CallStatus = (typeof CALL)[number];
export const PCR = ['draft', 'submitted', 'returned', 'approved'] as const;
export type PcrStatus = (typeof PCR)[number];

// A unit may skip forward (radio dead spots happen) and may always clear, but never moves backwards
// except by an explicit dispatcher correction.
const RESPONDER_NEXT: Record<ResponderStatus, readonly ResponderStatus[]> = {
  dispatched: ['enroute', 'on_scene', 'transporting', 'at_hospital', 'cleared'],
  enroute: ['on_scene', 'transporting', 'at_hospital', 'cleared'],
  on_scene: ['transporting', 'at_hospital', 'cleared'],
  transporting: ['at_hospital', 'cleared'],
  at_hospital: ['cleared'],
  cleared: [],
};
const RANK: Record<ResponderStatus, number> = { dispatched: 1, enroute: 2, on_scene: 3, transporting: 4, at_hospital: 5, cleared: 0 };

export type Transition = { ok: true; changed: boolean } | { ok: false; why: string };

export function responderTransition(from: ResponderStatus, to: ResponderStatus, byDispatch: boolean): Transition {
  if (from === to) return { ok: true, changed: false }; // idempotent: a repeated tap or retry is harmless
  if (RESPONDER_NEXT[from].includes(to)) return { ok: true, changed: true };
  if (byDispatch && from !== 'cleared') return { ok: true, changed: true }; // dispatcher correcting a mis-tap
  return { ok: false, why: from === 'cleared' ? 'This unit already cleared the call' : `A unit cannot go from ${from} back to ${to}; ask dispatch to correct it` };
}

export const isOpen = (s: CallStatus) => s !== 'closed' && s !== 'cancelled';

/** Call status is derived, never set directly: it is the furthest stage any active unit has reached. */
export function deriveCallStatus(current: CallStatus, responders: readonly ResponderStatus[]): CallStatus {
  if (!isOpen(current)) return current;
  const active = responders.filter((s) => s !== 'cleared');
  if (active.length) return active.reduce((a, s) => (RANK[s] > RANK[a] ? s : a), 'dispatched' as ResponderStatus) as CallStatus;
  if (!responders.length) return 'pending';
  return current === 'pending' ? 'dispatched' : current; // everyone cleared: keep the furthest stage reached
}

type PcrAction = 'save' | 'submit' | 'approve' | 'return' | 'delete' | 'addendum';
const PCR_ALLOWED: Record<PcrStatus, readonly PcrAction[]> = {
  draft: ['save', 'submit', 'delete'],
  returned: ['save', 'submit'],
  submitted: ['approve', 'return'],
  approved: ['addendum'], // terminal: an approved report is a locked medical record
};
const PCR_AFTER: Partial<Record<PcrAction, PcrStatus>> = { submit: 'submitted', approve: 'approved', return: 'returned' };

export function pcrTransition(from: PcrStatus, action: PcrAction): { ok: true; to: PcrStatus } | { ok: false; why: string } {
  if (!PCR_ALLOWED[from].includes(action))
    return { ok: false, why: from === 'approved' ? 'This report is approved and locked; add an addendum instead' : `A ${from} report cannot be ${action === 'save' ? 'edited' : action + 'ed'}` };
  return { ok: true, to: PCR_AFTER[action] ?? from };
}

/** Which deadline alarms are currently unmet for a call. Pure: (call facts, now) -> alarm kinds. */
export function dueAlarms(
  c: { status: CallStatus; priority: number; created_at: number; enroute_at?: number; on_scene_at?: number; activeUnits: number },
  now: number,
  deadline: { unassigned: readonly number[]; not_enroute: readonly number[]; not_on_scene: readonly number[] },
): ('unassigned' | 'not_enroute' | 'not_on_scene')[] {
  if (!isOpen(c.status)) return [];
  const age = now - c.created_at, p = Math.min(3, Math.max(1, c.priority)) - 1;
  const out: ('unassigned' | 'not_enroute' | 'not_on_scene')[] = [];
  if (c.activeUnits === 0 && !c.on_scene_at && age >= deadline.unassigned[p]) out.push('unassigned');
  if (!c.enroute_at && !c.on_scene_at && age >= deadline.not_enroute[p]) out.push('not_enroute');
  if (!c.on_scene_at && age >= deadline.not_on_scene[p]) out.push('not_on_scene');
  return out;
}
