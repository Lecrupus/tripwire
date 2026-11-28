// The decision function. Pure and deterministic: same inputs, same decision.
// No network, no clock, no LLM. Everything Tripwire does automatically comes from here,
// so this is the file with the most tests (test/evaluate.test.ts).
import type { Policy, OnBreach } from './policy.ts';
import type { Phase } from './state.ts';

/** One number per variant. null = no data (e.g. 0/0 rate). */
export interface PerVariant {
  control: number | null;
  treatment: number | null;
}

/** What the controller measured in one check. */
export interface Observation {
  ts: number;
  samples: PerVariant;
  guardrails: Record<string, PerVariant>;
  /** Same guardrails over policy.confirmWindow (short). Present only if the policy sets one. */
  confirm?: Record<string, PerVariant>;
}

export interface GuardrailResult {
  name: string;
  control: number | null;
  treatment: number | null;
  delta: number | null;
  breachedNow: boolean;
  /** Human-readable reasons this check breached, e.g. "Δ 0.186 > 0.02". */
  reasons: string[];
  streak: number;
  breachFor: number;
  onBreach: OnBreach;
}

export type Action =
  | 'NONE' //              not watching in this phase
  | 'INSUFFICIENT_DATA' // too few samples, no decision either way
  | 'HEALTHY' //           watched, all guardrails fine, step not finished yet
  | 'BREACHING' //         a guardrail breached but not for `breach_for` checks yet
  | 'ROLLBACK' //          unambiguous harm: pull the treatment
  | 'PAUSE' //             ambiguous harm: freeze and ask a human
  | 'STEP_PASSED'; //      step healthy for step_min_duration: ask a human to widen

export interface Decision {
  action: Action;
  results: GuardrailResult[];
  /** Updated consecutive-breach counters, keyed by guardrail name. */
  streaks: Record<string, number>;
  /** The guardrail that triggered ROLLBACK/PAUSE, if any. */
  trigger?: GuardrailResult;
  reason: string;
}

export interface EvalState {
  phase: Phase;
  stepStartedAt: number | null;
  streaks: Record<string, number>;
}

const WATCHED: Phase[] = ['RAMPING', 'AWAITING_APPROVAL'];

const fmt = (n: number) => (Math.abs(n) < 10 ? n.toFixed(4) : n.toFixed(1));

export function evaluate(policy: Policy, obs: Observation, state: EvalState, now: number): Decision {
  if (!WATCHED.includes(state.phase)) {
    return { action: 'NONE', results: [], streaks: state.streaks, reason: `not watching in phase ${state.phase}` };
  }

  // 1. Warm-up: right after an allocation change (start/approve/resume) the PromQL window still
  //    holds data from before the change (e.g. the errors that caused a rollback). Wait one window.
  if (state.phase === 'RAMPING' && state.stepStartedAt !== null && now - state.stepStartedAt < policy.windowMs) {
    return {
      action: 'INSUFFICIENT_DATA',
      results: [],
      streaks: state.streaks,
      reason: `warming up: ${Math.ceil((policy.windowMs - (now - state.stepStartedAt)) / 1000)}s until the ${policy.window} window only holds data from this step`,
    };
  }

  // 2. Minimum sample size. Never decide on tiny data: keep streaks exactly as they were.
  const { control, treatment } = obs.samples;
  const min = policy.minSamplesPerVariant;
  if (control === null || treatment === null || control < min || treatment < min) {
    return {
      action: 'INSUFFICIENT_DATA',
      results: [],
      streaks: state.streaks,
      reason: `need ≥${min} samples per variant, have control=${Math.round(control ?? 0)} treatment=${Math.round(treatment ?? 0)}`,
    };
  }

  // 3. Score each guardrail. Guardrails are "lower is better" (error rate, latency).
  const streaks: Record<string, number> = {};
  const results: GuardrailResult[] = policy.guardrails.map((g) => {
    const v = obs.guardrails[g.name] ?? { control: null, treatment: null };
    const delta = v.control !== null && v.treatment !== null ? v.treatment - v.control : null;
    const breachReasons = (x: PerVariant): string[] => {
      const out: string[] = [];
      const d = x.control !== null && x.treatment !== null ? x.treatment - x.control : null;
      if (g.maxAbsolute !== undefined && x.treatment !== null && x.treatment > g.maxAbsolute) out.push(`treatment ${fmt(x.treatment)} > ceiling ${g.maxAbsolute}`);
      if (g.maxDeltaVsControl !== undefined && d !== null && d > g.maxDeltaVsControl) out.push(`Δ vs control ${fmt(d)} > ${g.maxDeltaVsControl}`);
      return out;
    };
    const reasons = breachReasons(v);
    // Confirm window: is the problem still happening right now, or is the long window just remembering a finished burst?
    if (reasons.length > 0 && obs.confirm && policy.confirmWindow) {
      const c = obs.confirm[g.name];
      if (!c || breachReasons(c).length === 0) reasons.splice(0, reasons.length);
    }
    const breachedNow = reasons.length > 0;
    // Anti-flap: a single healthy check resets the streak.
    const streak = breachedNow ? (state.streaks[g.name] ?? 0) + 1 : 0;
    streaks[g.name] = streak;
    return { name: g.name, control: v.control, treatment: v.treatment, delta, breachedNow, reasons, streak, breachFor: g.breachFor, onBreach: g.onBreach };
  });

  // 4. Act. Rollback beats pause beats everything else.
  const confirmed = results.filter((r) => r.streak >= r.breachFor);
  const rollback = confirmed.find((r) => r.onBreach === 'rollback');
  if (rollback) {
    return { action: 'ROLLBACK', results, streaks, trigger: rollback, reason: `${rollback.name}: ${rollback.reasons.join('; ')} for ${rollback.streak}/${rollback.breachFor} checks` };
  }
  const pause = confirmed.find((r) => r.onBreach === 'pause_and_ask');
  if (pause) {
    return { action: 'PAUSE', results, streaks, trigger: pause, reason: `${pause.name}: ${pause.reasons.join('; ')} for ${pause.streak}/${pause.breachFor} checks (ambiguous: a human decides)` };
  }
  const breaching = results.filter((r) => r.breachedNow);
  if (breaching.length > 0) {
    return { action: 'BREACHING', results, streaks, reason: breaching.map((r) => `${r.name} ${r.streak}/${r.breachFor}`).join(', ') };
  }

  // 5. Healthy. Has the step run long enough to ask for approval?
  if (state.phase === 'RAMPING' && state.stepStartedAt !== null && now - state.stepStartedAt >= policy.stepMinDurationMs) {
    return { action: 'STEP_PASSED', results, streaks, reason: `healthy for ${Math.round((now - state.stepStartedAt) / 1000)}s ≥ step_min_duration` };
  }
  return { action: 'HEALTHY', results, streaks, reason: 'all guardrails within limits' };
}
