// Event-sourced rollout state.
// Every decision and action is appended to a JSONL log BEFORE side effects are confirmed.
// The current state is reduce(events), so after a crash Tripwire replays the log and
// finishes whatever was in flight (see `pendingAllocation`). Re-applying an allocation
// is a no-op in Flagsmith, which makes recovery idempotent.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';

export type Phase = 'IDLE' | 'RAMPING' | 'AWAITING_APPROVAL' | 'PAUSED' | 'ROLLED_BACK' | 'COMPLETE';

export type TripwireEvent = { ts: number } & (
  | { type: 'STARTED'; by: string }
  | { type: 'ALLOCATION_INTENT'; allocation: number; cause: string }
  | { type: 'ALLOCATION_APPLIED'; allocation: number; readBack: number; attempts: number }
  | { type: 'CHECK'; action: string; reason: string; streaks: Record<string, number>; samples: { control: number | null; treatment: number | null }; values: Record<string, { control: number | null; treatment: number | null }>; confirm?: Record<string, { control: number | null; treatment: number | null }> }
  | { type: 'ROLLBACK'; guardrail: string; reason: string; firstBreachAt: number }
  | { type: 'RECEIPT'; receipt: Receipt }
  | { type: 'PAUSED'; reason: string; by: string }
  | { type: 'AWAITING_APPROVAL'; step: number; allocation: number }
  | { type: 'APPROVED'; by: string; from: number; to: number }
  | { type: 'RESUMED'; by: string; allocation: number }
  | { type: 'COMPLETED'; by: string }
  | { type: 'EXTERNAL_CHANGE'; allocation: number | null; enabled: boolean | null; changedBy: string; source: string }
  | { type: 'FAULT_INJECTED'; mode: string; rate: number }
  | { type: 'HEALTH_REPORTED'; status: 'healthy' | 'unhealthy'; ok: boolean; detail: string }
  | { type: 'NOTIFIED'; channel: string; ok: boolean; detail: string }
  | { type: 'RESET'; by: string }
);

export interface Receipt {
  flag: string;
  environment: string;
  guardrail: string;
  reason: string;
  control: number | null;
  treatment: number | null;
  allocationBefore: number;
  firstBreachAt: number;
  faultInjectedAt: number | null;
  verifiedAt: number;
  /** first breaching check → flag verified off */
  detectToOffMs: number;
  /** fault injected → flag verified off (only when injected through Tripwire) */
  faultToOffMs: number | null;
  treatmentRequestsInWindow: number | null;
  undo: string;
}

export interface State {
  phase: Phase;
  /** index into policy.ramp of the current/last step; -1 before start */
  stepIndex: number;
  stepStartedAt: number | null;
  /** treatment % Tripwire last verified in Flagsmith */
  expectedAllocation: number;
  /** set when an allocation change was decided but not yet verified (crash recovery) */
  pendingAllocation: number | null;
  streaks: Record<string, number>;
  firstBreachAt: number | null;
  lastFaultAt: number | null;
  lastReason: string;
  receipts: Receipt[];
}

export const initialState = (): State => ({
  phase: 'IDLE',
  stepIndex: -1,
  stepStartedAt: null,
  expectedAllocation: 0,
  pendingAllocation: null,
  streaks: {},
  firstBreachAt: null,
  lastFaultAt: null,
  lastReason: 'not started',
  receipts: [],
});

/** Pure reducer: (state, event) -> state. `ramp` is needed to map steps to percentages. */
export function reduce(s: State, e: TripwireEvent, ramp: number[]): State {
  switch (e.type) {
    case 'RESET':
      return { ...initialState(), receipts: s.receipts };
    case 'STARTED':
      return { ...s, phase: 'RAMPING', stepIndex: 0, stepStartedAt: e.ts, streaks: {}, firstBreachAt: null, lastReason: `started by ${e.by}` };
    case 'ALLOCATION_INTENT':
      return { ...s, pendingAllocation: e.allocation };
    case 'ALLOCATION_APPLIED':
      return { ...s, pendingAllocation: null, expectedAllocation: e.readBack };
    case 'CHECK': {
      const breaching = Object.values(e.streaks).some((n) => n > 0);
      return {
        ...s,
        streaks: e.streaks,
        firstBreachAt: breaching ? (s.firstBreachAt ?? e.ts) : null,
        lastReason: e.reason,
      };
    }
    case 'ROLLBACK':
      return { ...s, phase: 'ROLLED_BACK', pendingAllocation: 0, lastReason: e.reason };
    case 'RECEIPT':
      return { ...s, receipts: [e.receipt, ...s.receipts].slice(0, 50), firstBreachAt: null, streaks: {} };
    case 'PAUSED':
      return { ...s, phase: 'PAUSED', lastReason: e.reason };
    case 'AWAITING_APPROVAL':
      return { ...s, phase: 'AWAITING_APPROVAL', lastReason: `step ${e.step + 1} (${e.allocation}%) healthy: waiting for a human to approve` };
    case 'APPROVED': {
      const next = s.stepIndex + 1;
      return { ...s, phase: 'RAMPING', stepIndex: Math.min(next, ramp.length - 1), stepStartedAt: e.ts, streaks: {}, firstBreachAt: null, lastReason: `approved by ${e.by}: ${e.from}% → ${e.to}%` };
    }
    case 'RESUMED':
      return { ...s, phase: 'RAMPING', stepStartedAt: e.ts, streaks: {}, firstBreachAt: null, lastReason: `resumed by ${e.by} at ${e.allocation}%` };
    case 'COMPLETED':
      return { ...s, phase: 'COMPLETE', lastReason: `promoted to 100% by ${e.by}` };
    case 'EXTERNAL_CHANGE':
      return { ...s, expectedAllocation: e.allocation ?? s.expectedAllocation };
    case 'FAULT_INJECTED':
      return { ...s, lastFaultAt: e.mode !== 'off' && e.rate > 0 ? e.ts : null }; // healing is not a fault
    default:
      return s;
  }
}

/** Append-only JSONL log. This file is the audit trail. */
export class EventLog {
  readonly path: string;
  readonly ramp: number[];
  state: State;
  events: TripwireEvent[] = [];

  constructor(path: string, ramp: number[]) {
    this.path = path;
    this.ramp = ramp;
    mkdirSync(dirname(path), { recursive: true });
    this.state = initialState();
    if (existsSync(path)) {
      for (const line of readFileSync(path, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try {
          const e = JSON.parse(line) as TripwireEvent;
          this.events.push(e);
          this.state = reduce(this.state, e, ramp);
        } catch {
          // A torn last line from a crash mid-write: skip it, the action is re-derived.
        }
      }
    }
  }

  append(e: TripwireEvent): State {
    appendFileSync(this.path, JSON.stringify(e) + '\n');
    this.events.push(e);
    if (this.events.length > 5000) this.events.splice(0, this.events.length - 5000);
    this.state = reduce(this.state, e, this.ramp);
    return this.state;
  }
}
