// The state machines are pure, so they are tested exhaustively: every (from, to) pair, not a sample.
import { describe, expect, test } from "vitest";
import { CALL, PCR, RESPONDER, deriveCallStatus, dueAlarms, pcrTransition, responderTransition } from "../convex/lib/fsm";
import { DEADLINE, HIST_RESPONSE } from "../convex/lib/limits";
import { histAdd, histPercentile, inc } from "../convex/lib/rollup";

describe("responder state machine", () => {
  const order = ['dispatched', 'enroute', 'on_scene', 'transporting', 'at_hospital'] as const;
  test("every pair of states has a defined, expected outcome", () => {
    for (const from of RESPONDER) for (const to of RESPONDER) {
      const self = responderTransition(from, to, false), desk = responderTransition(from, to, true);
      if (from === to) { expect(self).toEqual({ ok: true, changed: false }); expect(desk).toEqual({ ok: true, changed: false }); continue; }
      const forward = from !== 'cleared' && (to === 'cleared' || order.indexOf(to as any) > order.indexOf(from as any));
      expect(self.ok, `${from} -> ${to} by the unit`).toBe(forward);
      expect(desk.ok, `${from} -> ${to} by dispatch`).toBe(from !== 'cleared'); // dispatch may correct, but never resurrect a cleared unit
    }
  });
  test("a unit can never move itself backwards", () => {
    expect(responderTransition('on_scene', 'enroute', false).ok).toBe(false);
    expect(responderTransition('cleared', 'enroute', false).ok).toBe(false);
  });
});

describe("call status is derived from units", () => {
  test("furthest active unit wins; closed calls never change", () => {
    expect(deriveCallStatus('pending', [])).toBe('pending');
    expect(deriveCallStatus('pending', ['dispatched', 'enroute'])).toBe('enroute');
    expect(deriveCallStatus('enroute', ['on_scene', 'dispatched', 'cleared'])).toBe('on_scene');
    expect(deriveCallStatus('on_scene', ['cleared', 'cleared'])).toBe('on_scene');
    for (const terminal of ['closed', 'cancelled'] as const) for (const r of RESPONDER) expect(deriveCallStatus(terminal, [r])).toBe(terminal);
    for (const c of CALL) expect(CALL).toContain(deriveCallStatus(c, ['transporting']));
  });
});

describe("PCR state machine", () => {
  test("exactly these actions are allowed in each state", () => {
    const allowed: Record<string, string[]> = { draft: ['save', 'submit', 'delete'], returned: ['save', 'submit'], submitted: ['approve', 'return'], approved: ['addendum'] };
    for (const from of PCR) for (const action of ['save', 'submit', 'approve', 'return', 'delete', 'addendum'] as const)
      expect(pcrTransition(from, action).ok, `${action} while ${from}`).toBe(allowed[from].includes(action));
  });
  test("approved is terminal", () => {
    for (const action of ['save', 'submit', 'approve', 'return', 'delete'] as const) expect(pcrTransition('approved', action).ok).toBe(false);
  });
});

describe("deadline alarms", () => {
  const base = { status: 'pending' as const, priority: 1, created_at: 0, activeUnits: 0 };
  test("nothing is due before the first deadline, each alarm is due exactly at its deadline", () => {
    expect(dueAlarms(base, DEADLINE.unassigned[0] - 1, DEADLINE)).toEqual([]);
    expect(dueAlarms(base, DEADLINE.unassigned[0], DEADLINE)).toEqual(['unassigned']);
    expect(dueAlarms(base, DEADLINE.not_enroute[0], DEADLINE)).toEqual(['unassigned', 'not_enroute']);
    expect(dueAlarms(base, DEADLINE.not_on_scene[0], DEADLINE)).toEqual(['unassigned', 'not_enroute', 'not_on_scene']);
  });
  test("meeting a milestone silences its alarm; lower priorities get longer", () => {
    expect(dueAlarms({ ...base, activeUnits: 1, status: 'dispatched' }, DEADLINE.unassigned[0], DEADLINE)).toEqual([]);
    expect(dueAlarms({ ...base, activeUnits: 1, enroute_at: 5 }, DEADLINE.not_enroute[0], DEADLINE)).toEqual([]);
    expect(dueAlarms({ ...base, activeUnits: 1, enroute_at: 5, on_scene_at: 9 }, 1e12, DEADLINE)).toEqual([]);
    expect(dueAlarms({ ...base, priority: 3 }, DEADLINE.unassigned[0], DEADLINE)).toEqual([]);
    expect(dueAlarms({ ...base, status: 'closed' }, 1e12, DEADLINE)).toEqual([]);
    expect(dueAlarms({ ...base, priority: 99 }, DEADLINE.unassigned[2], DEADLINE)).toEqual(['unassigned']); // out-of-range priority is clamped, never ignored
  });
});

describe("fixed-size statistics", () => {
  test("histogram percentiles and overflow bucket", () => {
    let h: number[] = [];
    for (const s of [10, 20, 40, 100, 5000]) h = histAdd(h, s * 1000, HIST_RESPONSE);
    expect(h.length).toBe(HIST_RESPONSE.buckets);
    expect(histPercentile(h, 0.5, HIST_RESPONSE)).toBe(45_000);
    expect(h[HIST_RESPONSE.buckets - 1]).toBe(1);
    expect(histPercentile([], 0.5, HIST_RESPONSE)).toBeNull();
  });
  test("counters are capped and fold into Other", () => {
    let l: { k: string; n: number }[] = [];
    for (let i = 0; i < 200; i++) l = inc(l, `zone ${i}`);
    expect(l.length).toBeLessThanOrEqual(80);
    expect(l.reduce((a, e) => a + e.n, 0)).toBe(200);
    expect(inc([{ k: 'a', n: 1 }], 'a', -5)).toEqual([{ k: 'a', n: 0 }]);
  });
});
