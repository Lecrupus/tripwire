import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { evaluate, type Observation, type EvalState } from '../src/evaluate.ts';
import { parsePolicy, renderQuery } from '../src/policy.ts';
import { EventLog, initialState, reduce } from '../src/state.ts';

const policy = parsePolicy(`
flag: one_tap_booking
environment: production
ramp: [10, 25, 50]
check_interval: 5s
step_min_duration: 60s
window: 30s
sample_query: sum(increase(http_requests_total{variant="$VARIANT"}[$WINDOW]))
min_samples_per_variant: 50
guardrails:
  - name: booking_error_rate
    query: x
    max_absolute: 0.05
    max_delta_vs_control: 0.02
    breach_for: 2
    on_breach: rollback
  - name: p95_latency
    query: y
    max_delta_vs_control: 0.3
    breach_for: 2
    on_breach: pause_and_ask
`);

const T0 = 1_000_000;
const AFTER_WARMUP = 31_000; // window is 30s
const ramping = (over: Partial<EvalState> = {}): EvalState => ({ phase: 'RAMPING', stepStartedAt: T0 - AFTER_WARMUP, streaks: {}, ...over });
const obs = (err: [number, number], lat: [number, number] = [0.2, 0.2], samples: [number, number] = [500, 60]): Observation => ({
  ts: T0,
  samples: { control: samples[0], treatment: samples[1] },
  guardrails: {
    booking_error_rate: { control: err[0], treatment: err[1] },
    p95_latency: { control: lat[0], treatment: lat[1] },
  },
});

test('healthy check before step_min_duration → HEALTHY, streaks zero', () => {
  const d = evaluate(policy, obs([0.01, 0.012]), ramping(), T0 + 10_000);
  assert.ok(10_000 + AFTER_WARMUP < 60_000);
  assert.equal(d.action, 'HEALTHY');
  assert.deepEqual(d.streaks, { booking_error_rate: 0, p95_latency: 0 });
});

test('insufficient samples → no decision, streaks untouched (even with a huge error rate)', () => {
  const d = evaluate(policy, obs([0.01, 0.9], undefined, [500, 10]), ramping({ streaks: { booking_error_rate: 1 } }), T0);
  assert.equal(d.action, 'INSUFFICIENT_DATA');
  assert.deepEqual(d.streaks, { booking_error_rate: 1 });
});

test('null sample counts (no traffic yet) → INSUFFICIENT_DATA', () => {
  const o = obs([0.01, 0.01]);
  o.samples.treatment = null;
  assert.equal(evaluate(policy, o, ramping(), T0).action, 'INSUFFICIENT_DATA');
});

test('first breaching check → BREACHING, not rollback (anti-flap)', () => {
  const d = evaluate(policy, obs([0.008, 0.194]), ramping(), T0);
  assert.equal(d.action, 'BREACHING');
  assert.equal(d.streaks.booking_error_rate, 1);
});

test('second consecutive breach → ROLLBACK with evidence', () => {
  const d = evaluate(policy, obs([0.008, 0.194]), ramping({ streaks: { booking_error_rate: 1 } }), T0);
  assert.equal(d.action, 'ROLLBACK');
  assert.equal(d.trigger?.name, 'booking_error_rate');
  assert.match(d.reason, /ceiling 0.05/);
  assert.match(d.reason, /Δ vs control/);
});

test('flapping (breach, ok, breach) never rolls back', () => {
  let s = ramping();
  const seq: [number, number][] = [[0.01, 0.2], [0.01, 0.01], [0.01, 0.2], [0.01, 0.01], [0.01, 0.2]];
  for (const e of seq) {
    const d = evaluate(policy, obs(e), s, T0 + 1000);
    assert.notEqual(d.action, 'ROLLBACK');
    s = { ...s, streaks: d.streaks };
  }
});

test('delta-only breach: control also bad (shared outage) does not blame the treatment', () => {
  // Both variants at 30% errors: delta is 0, but the absolute ceiling still fires.
  // That is deliberate: above the hard ceiling, users are hurt either way.
  const d1 = evaluate(policy, obs([0.3, 0.3]), ramping({ streaks: { booking_error_rate: 1 } }), T0);
  assert.equal(d1.action, 'ROLLBACK');
  assert.deepEqual(d1.trigger?.reasons.length, 1);
  assert.match(d1.trigger!.reasons[0], /ceiling/);
  // Below the ceiling, a shared rise does not trigger.
  const d2 = evaluate(policy, obs([0.04, 0.045]), ramping({ streaks: { booking_error_rate: 1 } }), T0);
  assert.equal(d2.action, 'HEALTHY');
});

test('latency regression is ambiguous → PAUSE, never rollback', () => {
  const d = evaluate(policy, obs([0.01, 0.01], [0.2, 0.9]), ramping({ streaks: { p95_latency: 1 } }), T0);
  assert.equal(d.action, 'PAUSE');
  assert.equal(d.trigger?.name, 'p95_latency');
});

test('rollback beats pause when both confirmed', () => {
  const d = evaluate(policy, obs([0.01, 0.3], [0.2, 0.9]), ramping({ streaks: { p95_latency: 1, booking_error_rate: 1 } }), T0);
  assert.equal(d.action, 'ROLLBACK');
});

test('healthy for step_min_duration → STEP_PASSED (asks human; never widens itself)', () => {
  const d = evaluate(policy, obs([0.01, 0.011]), ramping(), T0 - AFTER_WARMUP + 60_000);
  assert.equal(d.action, 'STEP_PASSED');
});

test('awaiting approval keeps watching and can still roll back', () => {
  const s = ramping({ phase: 'AWAITING_APPROVAL', streaks: { booking_error_rate: 1 } });
  assert.equal(evaluate(policy, obs([0.01, 0.2]), s, T0 + 999_999).action, 'ROLLBACK');
  assert.equal(evaluate(policy, obs([0.01, 0.01]), { ...s, streaks: {} }, T0 + 999_999).action, 'HEALTHY');
});

test('warm-up after an allocation change: stale bad data in the window cannot trigger a second rollback', () => {
  const justResumed = ramping({ stepStartedAt: T0 - 5_000, streaks: { booking_error_rate: 1 } });
  const d = evaluate(policy, obs([0.01, 0.4]), justResumed, T0);
  assert.equal(d.action, 'INSUFFICIENT_DATA');
  assert.match(d.reason, /warming up/);
  assert.equal(evaluate(policy, obs([0.01, 0.4]), { ...justResumed, stepStartedAt: T0 - 31_000 }, T0).action, 'ROLLBACK');
});

test('confirm window: a finished burst still in the long window does not count; an ongoing failure does', () => {
  const p2 = parsePolicy(`
flag: f
environment: e
ramp: [10]
window: 60s
confirm_window: 20s
sample_query: q
min_samples_per_variant: 50
guardrails:
  - name: booking_error_rate
    query: x
    max_absolute: 0.05
    max_delta_vs_control: 0.03
    breach_for: 2
    on_breach: rollback
`);
  const s = ramping({ stepStartedAt: T0 - 61_000, streaks: { booking_error_rate: 1 } }); // past the 60s warm-up
  const o = (long: [number, number], short: [number, number]): Observation => ({
    ts: T0, samples: { control: 1600, treatment: 180 },
    guardrails: { booking_error_rate: { control: long[0], treatment: long[1] } },
    confirm: { booking_error_rate: { control: short[0], treatment: short[1] } },
  });
  // real blip from the benchmark: 60s window at 4.6–6%, burst already over → last 20s healthy
  const blip = evaluate(p2, o([0.009, 0.06], [0.01, 0.012]), s, T0);
  assert.equal(blip.action, 'HEALTHY');
  assert.equal(blip.streaks.booking_error_rate, 0);
  // ongoing failure: both windows bad → rollback
  assert.equal(evaluate(p2, o([0.009, 0.09], [0.01, 0.2]), s, T0).action, 'ROLLBACK');
});

test('not watched phases do nothing', () => {
  for (const phase of ['IDLE', 'PAUSED', 'ROLLED_BACK', 'COMPLETE'] as const) {
    assert.equal(evaluate(policy, obs([0, 1]), ramping({ phase }), T0).action, 'NONE');
  }
});

test('policy validation rejects ramps that reach 100 or go backwards', () => {
  const base = (ramp: string) => `flag: f\nenvironment: e\nramp: ${ramp}\nsample_query: q\nguardrails:\n  - name: g\n    query: q\n    max_absolute: 1\n`;
  assert.throws(() => parsePolicy(base('[10, 100]')), /exclusive/);
  assert.throws(() => parsePolicy(base('[25, 10]')), /increase/);
  assert.doesNotThrow(() => parsePolicy(base('[10, 50]')));
});

test('renderQuery substitutes variant and window', () => {
  assert.equal(renderQuery('a{v="$VARIANT"}[$WINDOW]', 'treatment', '30s'), 'a{v="treatment"}[30s]');
});

// ---- state machine / crash recovery ----

test('reducer: start → rollback leaves a pending 0% allocation until verified', () => {
  const ramp = [10, 25, 50];
  let s = initialState();
  s = reduce(s, { ts: 1, type: 'STARTED', by: 'me' }, ramp);
  s = reduce(s, { ts: 2, type: 'ALLOCATION_INTENT', allocation: 10, cause: 'start' }, ramp);
  s = reduce(s, { ts: 3, type: 'ALLOCATION_APPLIED', allocation: 10, readBack: 10, attempts: 1 }, ramp);
  assert.equal(s.phase, 'RAMPING');
  assert.equal(s.expectedAllocation, 10);
  s = reduce(s, { ts: 4, type: 'ROLLBACK', guardrail: 'g', reason: 'r', firstBreachAt: 3 }, ramp);
  assert.equal(s.phase, 'ROLLED_BACK');
  assert.equal(s.pendingAllocation, 0); // a crash here → recovery re-applies 0%
  s = reduce(s, { ts: 5, type: 'ALLOCATION_APPLIED', allocation: 0, readBack: 0, attempts: 1 }, ramp);
  assert.equal(s.pendingAllocation, null);
  assert.equal(s.expectedAllocation, 0);
});

test('reducer: approve walks the ramp one step at a time', () => {
  const ramp = [10, 25, 50];
  let s = reduce(initialState(), { ts: 1, type: 'STARTED', by: 'me' }, ramp);
  s = reduce(s, { ts: 2, type: 'AWAITING_APPROVAL', step: 0, allocation: 10 }, ramp);
  assert.equal(s.phase, 'AWAITING_APPROVAL');
  s = reduce(s, { ts: 3, type: 'APPROVED', by: 'me', from: 10, to: 25 }, ramp);
  assert.equal(s.phase, 'RAMPING');
  assert.equal(s.stepIndex, 1);
  assert.equal(s.stepStartedAt, 3);
});

test('event log: replaying the file after a "crash" restores the same state, torn last line ignored', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tw-'));
  const path = join(dir, 'events.jsonl');
  const ramp = [10, 25, 50];
  const a = new EventLog(path, ramp);
  a.append({ ts: 1, type: 'STARTED', by: 'me' });
  a.append({ ts: 2, type: 'ALLOCATION_INTENT', allocation: 10, cause: 'start' });
  a.append({ ts: 3, type: 'ALLOCATION_APPLIED', allocation: 10, readBack: 10, attempts: 1 });
  a.append({ ts: 4, type: 'ROLLBACK', guardrail: 'g', reason: 'r', firstBreachAt: 3 });
  appendFileSync(path, '{"ts":5,"type":"ALLOCATION_APP'); // process killed mid-write
  const b = new EventLog(path, ramp);
  assert.equal(b.state.phase, 'ROLLED_BACK');
  assert.equal(b.state.pendingAllocation, 0);
  assert.deepEqual(b.state, a.state);
});

test('healing the app (fault mode off) is not recorded as a fault', () => {
  const s1 = reduce(initialState(), { ts: 1000, type: 'FAULT_INJECTED', mode: 'errors', rate: 0.2 }, [10]);
  assert.equal(s1.lastFaultAt, 1000);
  const s2 = reduce(s1, { ts: 2000, type: 'FAULT_INJECTED', mode: 'off', rate: 0.2 }, [10]);
  assert.equal(s2.lastFaultAt, null);
});
