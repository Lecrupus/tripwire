// The control loop: observe → evaluate (pure) → act → record.
// Automatic actions: ROLLBACK (unambiguous harm) and PAUSE (ambiguous harm, or a human
// changed the flag behind Tripwire's back). Widening the rollout ALWAYS waits for a human.
import { evaluate, type Decision, type Observation } from './evaluate.ts';
import { FlagsmithClient } from './flagsmith.ts';
import type { Policy } from './policy.ts';
import { observe } from './prom.ts';
import { notify, receiptText } from './receipt.ts';
import { EventLog, type Receipt, type State } from './state.ts';
import type { Config } from './config.ts';

export interface SeriesPoint {
  ts: number;
  allocation: number;
  samples: Observation['samples'];
  values: Observation['guardrails'];
  action: string;
}

export class Controller {
  readonly policy: Policy;
  readonly cfg: Config;
  readonly fs: FlagsmithClient;
  readonly log: EventLog;
  /** Rolling chart data (in memory; the audit trail is the JSONL log). */
  series: SeriesPoint[] = [];
  lastDecision: Decision | null = null;
  lastError: string | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private timer: NodeJS.Timeout | null = null;

  constructor(policy: Policy, cfg: Config) {
    this.policy = policy;
    this.cfg = cfg;
    this.log = new EventLog(cfg.statePath, policy.ramp);
    this.fs = new FlagsmithClient({
      apiUrl: cfg.flagsmithApiUrl,
      apiKey: cfg.flagsmithApiKey,
      environmentKey: cfg.environmentKey,
      projectId: cfg.projectId,
      healthWebhookUrl: cfg.healthWebhookUrl,
      dashboardUrl: cfg.flagsmithDashboardUrl,
    });
    // Rebuild the chart from the audit log so a restart doesn't blank the UI.
    let alloc = 0;
    for (const e of this.log.events) {
      if (e.type === 'ALLOCATION_APPLIED') alloc = e.readBack;
      if (e.type === 'CHECK') this.series.push({ ts: e.ts, allocation: alloc, samples: e.samples, values: e.values, action: e.action });
    }
    this.series = this.series.slice(-720);
  }

  get state(): State {
    return this.log.state;
  }

  /** All mutations go through one queue: no two actions ever interleave. */
  serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  async init(): Promise<void> {
    await this.fs.resolve(this.policy.flag, this.policy.treatmentValue);
    await this.serial(() => this.recover());
  }

  start(): void {
    const loop = async () => {
      try {
        await this.serial(() => this.tick());
        this.lastError = null;
      } catch (e) {
        this.lastError = (e as Error).message;
        console.error('[tripwire] tick failed:', this.lastError);
      }
      this.timer = setTimeout(loop, this.policy.checkIntervalMs);
    };
    loop();
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
  }

  /** Crash recovery: finish anything the log says was decided but not verified. */
  private async recover(): Promise<void> {
    const s = this.state;
    if (s.pendingAllocation !== null) {
      console.log(`[tripwire] recovering: re-applying pending allocation ${s.pendingAllocation}%`);
      await this.applyPending('recovery');
    }
    // A rollback whose receipt was never written (crashed mid-rollback): finish it now.
    const lastRollback = this.lastIndexOf('ROLLBACK');
    if (s.phase === 'ROLLED_BACK' && lastRollback > this.lastIndexOf('RECEIPT')) {
      console.log('[tripwire] recovering: completing interrupted rollback');
      const e = this.log.events[lastRollback] as any;
      await this.finishRollback(e.guardrail, e.reason, e.firstBreachAt, null, null, this.state.stepIndex >= 0 ? this.policy.ramp[this.state.stepIndex] : 0);
    }
  }

  private lastIndexOf(type: string): number {
    for (let i = this.log.events.length - 1; i >= 0; i--) if (this.log.events[i].type === type) return i;
    return -1;
  }

  private async applyPending(cause: string): Promise<void> {
    const target = this.state.pendingAllocation;
    if (target === null) return;
    const { readBack, attempts } = await this.fs.setTreatmentAllocation(target);
    this.log.append({ ts: Date.now(), type: 'ALLOCATION_APPLIED', allocation: target, readBack, attempts });
    console.log(`[tripwire] allocation ${target}% verified (${cause}, ${attempts} attempt(s))`);
  }

  private async setAllocation(pct: number, cause: string): Promise<void> {
    this.log.append({ ts: Date.now(), type: 'ALLOCATION_INTENT', allocation: pct, cause });
    await this.applyPending(cause);
  }

  async tick(): Promise<void> {
    const now = Date.now();
    const obs = await observe(this.cfg.prometheusUrl, this.policy, now);
    const s = this.state;
    const watched = s.phase === 'RAMPING' || s.phase === 'AWAITING_APPROVAL';

    // Drift check (fallback for a missed webhook): did someone change the flag outside Tripwire?
    if (watched && s.pendingAllocation === null) {
      const live = await this.fs.read();
      if (live.treatmentAllocation !== s.expectedAllocation || !live.enabled) {
        this.externalChange(live.treatmentAllocation, live.enabled, 'unknown (detected by polling)', 'poll');
      }
    }

    const decision = evaluate(this.policy, obs, this.state, now);
    this.lastDecision = decision;
    this.series.push({ ts: now, allocation: this.state.expectedAllocation, samples: obs.samples, values: obs.guardrails, action: decision.action });
    if (this.series.length > 720) this.series.shift();

    if (decision.action === 'NONE') return;
    this.log.append({
      ts: now,
      type: 'CHECK',
      action: decision.action,
      reason: decision.reason,
      streaks: decision.streaks,
      samples: obs.samples,
      values: obs.guardrails,
      ...(obs.confirm ? { confirm: obs.confirm } : {}),
    });

    if (decision.action === 'ROLLBACK' && decision.trigger) {
      await this.rollback(decision, obs);
    } else if (decision.action === 'PAUSE') {
      this.log.append({ ts: now, type: 'PAUSED', reason: decision.reason, by: 'tripwire' });
      await this.tellHumans(`TRIPWIRE PAUSED · ${this.policy.flag}\n${decision.reason}\nRamp frozen at ${this.state.expectedAllocation}%. Decide: \`tripwire resume\` or \`tripwire rollback\`.`);
    } else if (decision.action === 'STEP_PASSED') {
      this.log.append({ ts: now, type: 'AWAITING_APPROVAL', step: s.stepIndex, allocation: this.state.expectedAllocation });
      const next = s.stepIndex + 1 < this.policy.ramp.length ? `${this.policy.ramp[s.stepIndex + 1]}%` : '100% (promote)';
      await this.tellHumans(`TRIPWIRE · ${this.policy.flag} step ${s.stepIndex + 1} healthy at ${this.state.expectedAllocation}%.\nApprove widening to ${next}: \`tripwire approve\``);
    }
  }

  private async rollback(decision: Decision, obs: Observation): Promise<void> {
    const t = decision.trigger!;
    const firstBreachAt = this.state.firstBreachAt ?? obs.ts;
    const before = this.state.expectedAllocation;
    this.log.append({ ts: Date.now(), type: 'ROLLBACK', guardrail: t.name, reason: decision.reason, firstBreachAt });
    await this.finishRollback(t.name, decision.reason, firstBreachAt, t.control, t.treatment, before, obs.samples.treatment);
  }

  private async finishRollback(guardrail: string, reason: string, firstBreachAt: number, control: number | null, treatment: number | null, before: number, treatmentRequests: number | null = null): Promise<void> {
    await this.applyPending('rollback'); // allocation → 0, verified
    const verifiedAt = Date.now();
    const fault = this.state.lastFaultAt;
    const receipt: Receipt = {
      flag: this.policy.flag,
      environment: this.policy.environment,
      guardrail,
      reason,
      control,
      treatment,
      allocationBefore: before,
      firstBreachAt,
      faultInjectedAt: fault,
      verifiedAt,
      detectToOffMs: verifiedAt - firstBreachAt,
      faultToOffMs: fault !== null && fault <= verifiedAt ? verifiedAt - fault : null,
      treatmentRequestsInWindow: treatmentRequests,
      undo: `tripwire resume ${this.policy.flag}`,
    };
    // Feature Health: the flag shows as Unhealthy in the Flagsmith dashboard, with the evidence.
    await this.reportHealth('unhealthy', [
      { title: 'Tripwire rolled back this flag', text: reason },
      { title: 'Action', text: `treatment allocation ${before}% → 0% (verified by read-back)` },
    ], [{ title: 'Tripwire receipt', url: `${this.cfg.publicUrl}/receipts/${verifiedAt}` }]);
    this.log.append({ ts: Date.now(), type: 'RECEIPT', receipt });
    await this.tellHumans(receiptText(receipt, this.fs.dashboardLink()));
  }

  private async reportHealth(status: 'healthy' | 'unhealthy', texts: { title: string; text: string }[], urls: { title: string; url: string }[]): Promise<void> {
    try {
      await this.fs.reportHealth(this.policy.flag, this.policy.environment, status, texts, urls);
      this.log.append({ ts: Date.now(), type: 'HEALTH_REPORTED', status, ok: true, detail: 'Flagsmith Feature Health webhook accepted' });
    } catch (e) {
      // Health reporting must never block the rollback itself.
      this.log.append({ ts: Date.now(), type: 'HEALTH_REPORTED', status, ok: false, detail: (e as Error).message });
    }
  }

  private async tellHumans(text: string): Promise<void> {
    console.log('\n' + text + '\n');
    const r = await notify(this.cfg.notifyWebhookUrl, text);
    this.log.append({ ts: Date.now(), type: 'NOTIFIED', channel: 'webhook', ok: r.ok, detail: r.detail });
  }

  externalChange(allocation: number | null, enabled: boolean | null, changedBy: string, source: string): boolean {
    const s = this.state;
    if (s.phase !== 'RAMPING' && s.phase !== 'AWAITING_APPROVAL') return false;
    const expected = s.pendingAllocation ?? s.expectedAllocation;
    if ((allocation === null || allocation === expected) && enabled !== false) return false;
    this.log.append({ ts: Date.now(), type: 'EXTERNAL_CHANGE', allocation, enabled, changedBy, source });
    const why = `flag changed outside Tripwire by ${changedBy}: treatment ${expected}% → ${allocation ?? '?'}%${enabled === false ? ', flag disabled' : ''}`;
    this.log.append({ ts: Date.now(), type: 'PAUSED', reason: why, by: 'tripwire' });
    void this.tellHumans(`TRIPWIRE PAUSED · ${this.policy.flag}\n${why}\nTripwire will not fight a human. Run \`tripwire resume\` to hand control back.`);
    return true;
  }

  // ---- Human actions (UI buttons, CLI, API). Each is explicit and logged with who did it. ----

  async humanStart(by: string): Promise<void> {
    return this.serial(async () => {
      if (this.state.phase !== 'IDLE') throw new Error(`cannot start from ${this.state.phase}; reset first`);
      this.log.append({ ts: Date.now(), type: 'STARTED', by });
      await this.setAllocation(this.policy.ramp[0], 'start');
      await this.reportHealth('healthy', [{ title: 'Tripwire', text: `guarded rollout started at ${this.policy.ramp[0]}% by ${by}` }], []);
    });
  }

  async humanApprove(by: string): Promise<void> {
    return this.serial(async () => {
      const s = this.state;
      if (s.phase !== 'AWAITING_APPROVAL') throw new Error(`nothing to approve (phase ${s.phase})`);
      const from = s.expectedAllocation;
      if (s.stepIndex + 1 >= this.policy.ramp.length) {
        await this.setAllocation(100, 'promote');
        this.log.append({ ts: Date.now(), type: 'COMPLETED', by });
        await this.tellHumans(`TRIPWIRE · ${this.policy.flag} promoted to 100% by ${by}. Rollout complete.`);
        return;
      }
      const to = this.policy.ramp[s.stepIndex + 1];
      this.log.append({ ts: Date.now(), type: 'APPROVED', by, from, to });
      await this.setAllocation(to, 'approve');
    });
  }

  async humanResume(by: string): Promise<void> {
    return this.serial(async () => {
      const s = this.state;
      if (s.phase !== 'ROLLED_BACK' && s.phase !== 'PAUSED') throw new Error(`nothing to resume (phase ${s.phase})`);
      const pct = this.policy.ramp[Math.max(0, s.stepIndex)];
      this.log.append({ ts: Date.now(), type: 'RESUMED', by, allocation: pct });
      await this.setAllocation(pct, 'resume');
      await this.reportHealth('healthy', [{ title: 'Tripwire', text: `resumed at ${pct}% by ${by}` }], []);
    });
  }

  async humanRollback(by: string): Promise<void> {
    return this.serial(async () => {
      if (this.state.phase === 'IDLE' || this.state.phase === 'ROLLED_BACK') throw new Error(`nothing to roll back (phase ${this.state.phase})`);
      const before = this.state.expectedAllocation;
      const reason = `manual rollback by ${by}`;
      this.log.append({ ts: Date.now(), type: 'ROLLBACK', guardrail: 'manual', reason, firstBreachAt: Date.now() });
      await this.finishRollback('manual', reason, Date.now(), null, null, before);
    });
  }

  async humanPause(by: string): Promise<void> {
    return this.serial(async () => {
      this.log.append({ ts: Date.now(), type: 'PAUSED', reason: `paused by ${by}`, by });
    });
  }

  async humanReset(by: string): Promise<void> {
    return this.serial(async () => {
      this.log.append({ ts: Date.now(), type: 'RESET', by });
      await this.setAllocation(0, 'reset');
      await this.reportHealth('healthy', [{ title: 'Tripwire', text: `reset by ${by}` }], []);
    });
  }

  /** Demo fault injection: forwards to the sample app's chaos endpoint and records the time for MTTR. */
  async injectFault(mode: string, rate: number): Promise<void> {
    if (!this.cfg.chaosUrl) throw new Error('fault injection not configured (CHAOS_URL)');
    const res = await fetch(this.cfg.chaosUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(this.cfg.chaosToken ? { authorization: `Bearer ${this.cfg.chaosToken}` } : {}) },
      body: JSON.stringify({ mode, rate }),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error(`chaos endpoint → ${res.status}`);
    this.log.append({ ts: Date.now(), type: 'FAULT_INJECTED', mode, rate });
  }
}
