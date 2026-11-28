// tripwire.yaml -> a validated Policy object.
// The policy is the reusable contract: any app, any multivariate flag,
// as long as the app's metrics carry a `variant` label.
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';

export type OnBreach = 'rollback' | 'pause_and_ask';

export interface Guardrail {
  name: string;
  /** PromQL. `$VARIANT` and `$WINDOW` are substituted per check. */
  query: string;
  /** Hard ceiling for the treatment value (e.g. 0.05 = 5% errors). */
  maxAbsolute?: number;
  /** Max allowed (treatment - control). Derive from A/A noise, see docs/thresholds.md. */
  maxDeltaVsControl?: number;
  /** Consecutive breaching checks before acting (anti-flap). */
  breachFor: number;
  onBreach: OnBreach;
}

export interface Policy {
  flag: string;
  environment: string;
  /** The multivariate option value that is "the new thing". Everything else is control. */
  treatmentValue: string;
  /** Percent of users on treatment at each watched step. Approval after the last step promotes to 100%. */
  ramp: number[];
  checkIntervalMs: number;
  stepMinDurationMs: number;
  /** PromQL window used inside queries ($WINDOW). */
  window: string;
  windowMs: number;
  /** Optional short window: a breach only counts if it is ALSO visible here (the problem is still happening).
   *  Consecutive checks over an overlapping long window are not independent, so a finished 5 s burst would
   *  otherwise count as several "consecutive" breaches. */
  confirmWindow?: string;
  /** PromQL returning the number of requests per variant in the window. */
  sampleQuery: string;
  minSamplesPerVariant: number;
  guardrails: Guardrail[];
}

export function parseDuration(v: unknown, field: string): number {
  if (typeof v === 'number') return v * 1000;
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/.exec(String(v ?? '').trim());
  if (!m) throw new Error(`${field}: expected a duration like "15s" or "2m", got ${JSON.stringify(v)}`);
  const n = Number(m[1]);
  const unit = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[m[2] as 'ms' | 's' | 'm' | 'h'];
  return n * unit;
}

function req<T>(v: T | undefined | null, field: string): T {
  if (v === undefined || v === null || v === '') throw new Error(`tripwire.yaml: "${field}" is required`);
  return v;
}

export function parsePolicy(text: string): Policy {
  const raw = parse(text) ?? {};
  const ramp: number[] = req(raw.ramp, 'ramp');
  if (!Array.isArray(ramp) || ramp.length === 0) throw new Error('ramp: must be a non-empty list of percentages');
  ramp.forEach((p, i) => {
    if (typeof p !== 'number' || p <= 0 || p >= 100) throw new Error(`ramp[${i}]: must be between 0 and 100 (exclusive); approval after the last step promotes to 100%`);
    if (i > 0 && p <= ramp[i - 1]) throw new Error('ramp: steps must increase');
  });

  const guardrails: Guardrail[] = (req(raw.guardrails, 'guardrails') as any[]).map((g, i) => {
    const name = req(g.name, `guardrails[${i}].name`);
    const onBreach = g.on_breach ?? 'pause_and_ask';
    if (onBreach !== 'rollback' && onBreach !== 'pause_and_ask') throw new Error(`guardrails[${i}].on_breach: "rollback" or "pause_and_ask"`);
    if (g.max_absolute === undefined && g.max_delta_vs_control === undefined) {
      throw new Error(`guardrails[${i}] (${name}): set max_absolute and/or max_delta_vs_control`);
    }
    return {
      name,
      query: req(g.query, `guardrails[${i}].query`),
      maxAbsolute: g.max_absolute,
      maxDeltaVsControl: g.max_delta_vs_control,
      breachFor: g.breach_for ?? 2,
      onBreach,
    };
  });

  return {
    flag: req(raw.flag, 'flag'),
    environment: req(raw.environment, 'environment'),
    treatmentValue: raw.treatment_value ?? 'treatment',
    ramp,
    checkIntervalMs: parseDuration(raw.check_interval ?? '15s', 'check_interval'),
    stepMinDurationMs: parseDuration(raw.step_min_duration ?? '30m', 'step_min_duration'),
    window: raw.window ?? '1m',
    windowMs: parseDuration(raw.window ?? '1m', 'window'),
    confirmWindow: raw.confirm_window === undefined ? undefined : (parseDuration(raw.confirm_window, 'confirm_window'), String(raw.confirm_window)),
    sampleQuery: req(raw.sample_query, 'sample_query'),
    minSamplesPerVariant: raw.min_samples_per_variant ?? 200,
    guardrails,
  };
}

export function loadPolicy(path: string): Policy {
  return parsePolicy(readFileSync(path, 'utf8'));
}

/** Fill in the template variables of a PromQL query. */
export function renderQuery(q: string, variant: string, window: string): string {
  return q.replaceAll('$VARIANT', variant).replaceAll('$WINDOW', window);
}
