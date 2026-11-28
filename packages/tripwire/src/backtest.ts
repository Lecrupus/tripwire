// Backtest: replay a policy over metrics Prometheus already has, with the SAME evaluate() the live
// controller runs. Nothing is written to Flagsmith. Use it to ask "would Tripwire have caught last
// Tuesday's incident?" or "how often would this policy have fired on a normal day?" before you
// give Tripwire control of a real flag.
//
// Assumption, stated in the output: a rollout at the current allocation started at `from`
// (so the warm-up rule applies from there). After a would-be ROLLBACK or PAUSE the replay re-arms
// as if a human resumed at that moment, so one run lists every action the policy would have taken.
import { evaluate, type Action, type Observation, type PerVariant } from './evaluate.ts';
import { renderQuery, type Policy } from './policy.ts';

export interface BacktestEvent {
  ts: number;
  action: Action;
  reason: string;
}
export interface BacktestResult {
  from: number;
  to: number;
  stepMs: number;
  checks: number;
  counts: Partial<Record<Action, number>>;
  /** Every would-be ROLLBACK / PAUSE, in order. */
  actions: BacktestEvent[];
  /** Every change of decision (compact timeline). */
  timeline: BacktestEvent[];
}

/** One range query → value per evaluation timestamp (ms). NaN/Inf/absent = null ("no data"). */
async function promRange(baseUrl: string, query: string, from: number, to: number, stepMs: number): Promise<Map<number, number | null>> {
  const qs = new URLSearchParams({ query, start: String(from / 1000), end: String(to / 1000), step: `${stepMs / 1000}s` });
  const res = await fetch(`${baseUrl}/api/v1/query_range?${qs}`, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`Prometheus ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const body: any = await res.json();
  const out = new Map<number, number | null>();
  // Queries aggregate to one series; sum defensively if a query returns several (same as the live client).
  for (const series of body?.data?.result ?? []) {
    for (const [t, v] of series.values ?? []) {
      const ms = Math.round(Number(t) * 1000);
      const n = Number(v);
      const prev = out.get(ms);
      out.set(ms, !Number.isFinite(n) || prev === null ? null : (prev ?? 0) + n);
    }
  }
  return out;
}

export async function backtest(promUrl: string, policy: Policy, from: number, to: number, stepMs = policy.checkIntervalMs): Promise<BacktestResult> {
  const both = async (q: string, window = policy.window) => {
    const [c, t] = await Promise.all([
      promRange(promUrl, renderQuery(q, 'control', window), from, to, stepMs),
      promRange(promUrl, renderQuery(q, 'treatment', window), from, to, stepMs),
    ]);
    return (ts: number): PerVariant => ({ control: c.get(ts) ?? null, treatment: t.get(ts) ?? null });
  };
  const samples = await both(policy.sampleQuery);
  const guards = await Promise.all(policy.guardrails.map(async (g) => [g.name, await both(g.query)] as const));
  const confirms = policy.confirmWindow ? await Promise.all(policy.guardrails.map(async (g) => [g.name, await both(g.query, policy.confirmWindow)] as const)) : null;

  let state = { phase: 'RAMPING' as const, stepStartedAt: from as number | null, streaks: {} as Record<string, number> };
  const result: BacktestResult = { from, to, stepMs, checks: 0, counts: {}, actions: [], timeline: [] };
  let last: Action | null = null;
  for (let ts = from; ts <= to; ts += stepMs) {
    const obs: Observation = {
      ts,
      samples: samples(ts),
      guardrails: Object.fromEntries(guards.map(([n, f]) => [n, f(ts)])),
      ...(confirms ? { confirm: Object.fromEntries(confirms.map(([n, f]) => [n, f(ts)])) } : {}),
    };
    const d = evaluate(policy, obs, state, ts);
    const action: Action = d.action === 'STEP_PASSED' ? 'HEALTHY' : d.action; // a replay never widens
    result.checks++;
    result.counts[action] = (result.counts[action] ?? 0) + 1;
    if (action !== last) result.timeline.push({ ts, action, reason: d.reason });
    last = action;
    if (action === 'ROLLBACK' || action === 'PAUSE') {
      result.actions.push({ ts, action, reason: d.reason });
      state = { ...state, stepStartedAt: ts, streaks: {} }; // re-arm, as if a human resumed now
    } else {
      state = { ...state, streaks: d.streaks };
    }
  }
  return result;
}

/** "-30m", "-2h", "now", an ISO date or epoch ms → epoch ms. */
export function parseTime(s: string | undefined, now = Date.now()): number {
  if (!s || s === 'now') return now;
  const rel = /^-(\d+)(s|m|h|d)$/.exec(s);
  if (rel) return now - Number(rel[1]) * { s: 1e3, m: 6e4, h: 3.6e6, d: 8.64e7 }[rel[2] as 's' | 'm' | 'h' | 'd'];
  const n = /^\d{12,}$/.test(s) ? Number(s) : Date.parse(s);
  if (!Number.isFinite(n)) throw new Error(`can't read time "${s}" (use -30m, -2h, now, an ISO date or epoch ms)`);
  return n;
}
