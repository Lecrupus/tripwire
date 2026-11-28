// Scenario matrix against the live stack. Every run: fresh rollout at 10% → (optional) fault → observe.
// Records what Tripwire did, how fast, how many bookings failed, and whether a conventional
// aggregate alert (all traffic, error rate > 5% for 2 min) would ever have fired.
//   node scripts/bench.ts [repeatScale=1]
// Writes results/bench.json and EVAL.md.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { chaos, freshRollout, now, prom, promRange, sleep, state, tw, waitFor } from './harness.ts';

type Expect = 'ROLLBACK' | 'PAUSE' | 'NONE';
interface Scenario {
  name: string;
  description: string;
  expect: Expect;
  runs: number;
  observeMs: number;
  inject: () => Promise<void>;
}

const reportOnly = process.argv[2] === 'report'; // `node scripts/bench.ts report`: rewrite EVAL.md from results/bench.json, run nothing
const scale = reportOnly ? 1 : Number(process.argv[2] ?? 1);
const only = process.argv[3] ? new Set(process.argv[3].split(',')) : null; // rerun a subset, merge into results/bench.json
let runId = 0; // background injectors stop as soon as their run is over
mkdirSync('results', { recursive: true });
const restartTripwire = () => execFileSync('docker', ['compose', 'restart', 'tripwire'], { stdio: 'ignore' });

const scenarios: Scenario[] = [
  { name: 'healthy', description: 'no fault (A/A): nothing should happen', expect: 'NONE', runs: 6, observeMs: 150_000, inject: async () => {} },
  { name: 'errors_20', description: '1 in 5 one-tap bookings fail', expect: 'ROLLBACK', runs: 6, observeMs: 90_000, inject: () => tw('fault', { mode: 'errors', rate: 0.2 }) },
  { name: 'errors_5', description: '1 in 20 one-tap bookings fail (subtle)', expect: 'ROLLBACK', runs: 5, observeMs: 120_000, inject: () => tw('fault', { mode: 'errors', rate: 0.05 }) },
  {
    name: 'slow_burn', description: 'failure rate creeps 1% → 6% over 2 min', expect: 'ROLLBACK', runs: 4, observeMs: 200_000,
    inject: async () => {
      const mine = runId;
      void (async () => {
        for (const r of [0.01, 0.02, 0.03, 0.04, 0.05, 0.06]) {
          if (runId !== mine) return; // v1 bug: without this, a sleeping injector leaked faults into the NEXT run
          const s = await state();
          if (s.state.phase === 'ROLLED_BACK') return;
          await tw('fault', { mode: 'errors', rate: r }).catch(() => {});
          await sleep(20_000);
        }
      })();
    },
  },
  {
    name: 'blip', description: 'one 5-second burst of failures, then healthy: should NOT roll back', expect: 'NONE', runs: 4, observeMs: 120_000,
    inject: async () => {
      await tw('fault', { mode: 'errors', rate: 0.2 });
      await sleep(5_000);
      await tw('fault', { mode: 'off', rate: 0 });
    },
  },
  { name: 'latency', description: '+900 ms on one-tap: ambiguous → pause and ask', expect: 'PAUSE', runs: 3, observeMs: 120_000, inject: () => tw('fault', { mode: 'latency', rate: 1 }) },
  {
    name: 'crash', description: 'fault injected, then the Tripwire container is restarted', expect: 'ROLLBACK', runs: 3, observeMs: 120_000,
    inject: async () => {
      await tw('fault', { mode: 'errors', rate: 0.2 });
      restartTripwire();
    },
  },
];

const ERR_ALL = 'sum(rate(http_requests_total{route="/book",status=~"5.."}[1m])) / sum(rate(http_requests_total{route="/book"}[1m]))';

interface Run {
  scenario: string;
  expect: Expect;
  outcome: Expect;
  correct: boolean;
  faultAt: number;
  outcomeAt: number | null;
  faultToActionS: number | null;
  failedTreatmentBookings: number | null;
  treatmentFailuresPerMinute: number | null;
  aggregateMaxErrorRate: number | null;
  aggregateAlertWouldFire: boolean;
}

const runs: Run[] = reportOnly ? JSON.parse(readFileSync('results/bench.json', 'utf8')).runs : [];
const active = reportOnly ? [] : scenarios.filter((s) => !only || only.has(s.name));
const total = active.reduce((a, s) => a + Math.max(1, Math.round(s.runs * scale)), 0);
let i = 0;
for (const sc of active) {
  for (let k = 0; k < Math.max(1, Math.round(sc.runs * scale)); k++) {
    i++;
    console.log(`[${i}/${total}] ${sc.name} #${k + 1}: ${sc.description}`);
    await freshRollout(() => {});
    const faultAt = now();
    await sc.inject();
    if (sc.name === 'crash') await waitFor(() => true, 20_000).catch(() => {}); // tripwire is restarting
    let r = await waitFor((s) => s?.state && (s.state.phase === 'ROLLED_BACK' || s.state.phase === 'PAUSED'), sc.observeMs).catch(() => ({ ok: false, s: null, at: now() }));
    // crash: the state endpoint is down for a few seconds; retry until the observation window ends
    while (!r.ok && now() - faultAt < sc.observeMs) {
      await sleep(2000);
      r = await waitFor((s) => s?.state && (s.state.phase === 'ROLLED_BACK' || s.state.phase === 'PAUSED'), sc.observeMs - (now() - faultAt)).catch(() => ({ ok: false, s: null, at: now() }));
    }
    let outcome: Expect = 'NONE';
    let outcomeAt: number | null = null;
    if (r.ok) {
      outcome = r.s.state.phase === 'ROLLED_BACK' ? 'ROLLBACK' : 'PAUSE';
      const rec = r.s.state.receipts?.[0];
      outcomeAt = outcome === 'ROLLBACK' && rec && rec.verifiedAt >= faultAt ? rec.verifiedAt : r.at;
    }
    const end = outcomeAt ?? now();
    const spanS = Math.max(5, Math.round((end - faultAt) / 1000));
    const failed = sc.name === 'healthy' ? null : await prom(`sum(increase(http_requests_total{route="/book",variant="treatment",status="500"}[${spanS}s]))`, end + 5000);
    const agg = await promRange(ERR_ALL, faultAt, Math.max(end, faultAt + sc.observeMs / 2), 5);
    const aggMax = agg.length ? Math.max(...agg.map(([, v]) => v)) : null;
    // conventional alert: aggregate error rate > 5% continuously for 2 minutes (24 points at 5s)
    let streak = 0, fired = false;
    for (const [, v] of agg) { streak = v > 0.05 ? streak + 1 : 0; if (streak >= 24) fired = true; }
    const run: Run = {
      scenario: sc.name, expect: sc.expect, outcome, correct: outcome === sc.expect, faultAt, outcomeAt,
      faultToActionS: outcomeAt ? (outcomeAt - faultAt) / 1000 : null,
      failedTreatmentBookings: failed === null ? null : Math.round(failed),
      treatmentFailuresPerMinute: failed !== null && outcomeAt ? (failed / spanS) * 60 : null,
      aggregateMaxErrorRate: aggMax, aggregateAlertWouldFire: fired,
    };
    runs.push(run);
    console.log(`   → ${outcome}${run.faultToActionS ? ` in ${run.faultToActionS.toFixed(1)}s` : ''}${run.correct ? '' : `  (expected ${sc.expect})`} · failed one-tap bookings ${run.failedTreatmentBookings ?? '-'} · aggregate max ${aggMax === null ? '-' : (aggMax * 100).toFixed(1) + '%'}`);
    runId++;
    await chaos('off');
    writeFileSync(only ? 'results/bench-rerun.json' : 'results/bench.json', JSON.stringify({ generatedAt: new Date().toISOString(), runs }, null, 2));
  }
}
if (!reportOnly) await tw('reset').catch(() => {});
if (only && !reportOnly && existsSync('results/bench.json')) {
  // merge: replace the rerun scenarios' runs in the full result set
  const prev: Run[] = JSON.parse(readFileSync('results/bench.json', 'utf8')).runs;
  runs.splice(0, runs.length, ...prev.filter((r) => !only.has(r.scenario)), ...runs);
  runs.sort((a, b) => scenarios.findIndex((s) => s.name === a.scenario) - scenarios.findIndex((s) => s.name === b.scenario));
  writeFileSync('results/bench.json', JSON.stringify({ generatedAt: new Date().toISOString(), rerun: [...only], runs }, null, 2));
}

// ---------- EVAL.md ----------
const med = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : NaN; };
const fmt = (x: number, d = 1) => (Number.isFinite(x) ? x.toFixed(d) : '–');
const faultRuns = runs.filter((r) => r.expect === 'ROLLBACK');
const healthyRuns = runs.filter((r) => r.expect === 'NONE');
const aa = existsSync('results/aa.json') ? JSON.parse(readFileSync('results/aa.json', 'utf8')) : null;
const bv = existsSync('results/backtest-validation.json') ? JSON.parse(readFileSync('results/backtest-validation.json', 'utf8')) : null;
const reuse = existsSync('results/reuse.log') ? readFileSync('results/reuse.log', 'utf8').trim() : null;

let md = `# Evaluation

Generated by \`node scripts/bench.ts\` on ${reportOnly ? JSON.parse(readFileSync('results/bench.json', 'utf8')).generatedAt : new Date().toISOString()} against the live \`docker compose\` stack:
self-hosted Flagsmith, ClinicQ, Prometheus and Tripwire, using \`tripwire.yaml\` as committed. Raw per-run data: [\`results/bench.json\`](results/bench.json).
**${runs.length} runs** across ${scenarios.length} scenarios. Every run starts a fresh guarded rollout at 10%, waits for the controller to be live, then injects the scenario.
Traffic is \`traffic-gen\` (synthetic, ~30 req/s, labelled \`source="synthetic"\` in metrics).

## Headline

| | value |
|---|---|
| Detection (fault scenarios rolled back) | **${faultRuns.filter((r) => r.outcome === 'ROLLBACK').length}/${faultRuns.length}** |
| False actions on healthy / blip runs | **${healthyRuns.filter((r) => r.outcome !== 'NONE').length}/${healthyRuns.length}** |
| Latency regressions paused (not rolled back) | ${runs.filter((r) => r.expect === 'PAUSE' && r.outcome === 'PAUSE').length}/${runs.filter((r) => r.expect === 'PAUSE').length} |
| Median fault → flag verified off (\`errors_20\`) | **${fmt(med(runs.filter((r) => r.scenario === 'errors_20' && r.faultToActionS).map((r) => r.faultToActionS!)))} s** |
| Median failed one-tap bookings before rollback (\`errors_20\`) | ${fmt(med(runs.filter((r) => r.scenario === 'errors_20' && r.failedTreatmentBookings !== null).map((r) => r.failedTreatmentBookings!)), 0)} |
| Conventional aggregate alert (all traffic > 5% for 2 min) would have fired | **${runs.filter((r) => r.aggregateAlertWouldFire).length}/${runs.filter((r) => r.expect !== 'NONE').length}** fault runs |

## Per scenario

| scenario | what happens | expected | runs | correct | median fault→action | median failed one-tap bookings | max aggregate error rate | aggregate alert fired |
|---|---|---|---|---|---|---|---|---|
`;
for (const sc of scenarios) {
  const rs = runs.filter((r) => r.scenario === sc.name);
  if (!rs.length) continue;
  md += `| \`${sc.name}\` | ${sc.description} | ${sc.expect} | ${rs.length} | ${rs.filter((r) => r.correct).length}/${rs.length} | ${fmt(med(rs.filter((r) => r.faultToActionS).map((r) => r.faultToActionS!)))} s | ${fmt(med(rs.filter((r) => r.failedTreatmentBookings !== null).map((r) => r.failedTreatmentBookings!)), 0)} | ${fmt(Math.max(...rs.map((r) => r.aggregateMaxErrorRate ?? 0)) * 100)}% | ${rs.filter((r) => r.aggregateAlertWouldFire).length}/${rs.length} |\n`;
}
const perMin = med(runs.filter((r) => r.scenario === 'errors_20' && r.treatmentFailuresPerMinute).map((r) => r.treatmentFailuresPerMinute!));
md += `
## The baseline: why a normal alert misses this

A canary at 10% dilutes the failure. When 1 in 5 one-tap bookings fail, the **aggregate** error rate across all patients is only
about 10% × 20% + 1% background ≈ 3%. A typical "error rate > 5% for 2 minutes" alert on the whole service never fires; the
"aggregate alert fired" column measures exactly that on the same Prometheus data. Tripwire compares **treatment against control**
using the \`variant\` label from the Flagsmith evaluation, which is why it sees the failure.

Without Tripwire the failure continues until a human notices. At the measured rate of **${fmt(perMin, 0)} failed one-tap bookings per
minute** (errors_20 at 10%), each extra minute of a manual response costs about that many failed bookings. We do not claim a
specific human MTTR. That depends on the team, so the per-minute cost is reported for you to apply.
${aa ? `
## Thresholds

\`max_delta_vs_control\` values come from an A/A run (${aa.minutes} min, ${aa.falseActions} false actions); see [docs/thresholds.md](docs/thresholds.md).
` : ''}${bv ? `
## Backtest fidelity

\`tripwire backtest\` replays a policy over Prometheus history with the same \`evaluate()\` the live controller runs, so teams can see
what it would have done before handing it a real flag. To check the replay is faithful, \`node scripts/backtest-validate.ts\` replayed
every run above from the moment its rollout started (taken from Tripwire's own audit log) and compared the first would-be action with
the live outcome: **same decision in ${bv.summary.agree}/${bv.summary.runs} runs** (including the one false blip rollback, which the replay
also flags). Median timing difference ${bv.summary.medianAbsTimingDiffS} s, max ${bv.summary.maxAbsTimingDiffS} s: the replay checks on its own 5 s grid.
Raw data: [\`results/backtest-validation.json\`](results/backtest-validation.json).
` : ''}${reuse ? `
## Reuse on a second app

[\`examples/pharmacy\`](examples/pharmacy): a Python service (official \`flagsmith\` Python SDK, flag \`fast_refill\`, metric
\`refill_requests_total\`) guarded by a second Tripwire container from the same image, configured only by its own policy file.
\`node scripts/prove-reuse.ts\` (one run, 20 req/s synthetic load):

\`\`\`
${reuse}
\`\`\`
` : ''}
## Honest caveats

- Synthetic traffic on one machine. The fault is injected (\`/admin/chaos\` in ClinicQ). It does not come from a real bug.
- The time from a fault to the action includes the ${'60s'} metrics window filling up. A shorter window detects faster but is noisier: that is a policy trade-off (see thresholds).
- The \`crash\` scenario restarts the container. It does not kill it mid-API-call. The JSONL replay plus pending-allocation recovery is unit-tested separately (\`packages/tripwire/test\`).
- Segment-specific rollback is not implemented. Tripwire acts on the environment-level allocation.
- **Harness bug found and fixed:** in the first full run, the \`slow_burn\` injector kept sleeping after its run ended and injected faults
  into the following runs. That made 3 of 4 \`blip\` runs look like false rollbacks, and some slow-burn runs "roll back" in 2 s.
  Those scenarios were re-run with a per-run cancellation token.
- **Design change driven by this benchmark: \`confirm_window\`.** Without it, 2 of 4 clean \`blip\` runs rolled back: a 5 s burst
  stays in the 60 s window for a minute, so "2 consecutive breaching checks" (5 s apart) counted the same finished burst twice.
  Now a breach must also show in the last 20 s (unit test: \`confirm window\`). Pre-change data: [\`results/bench-v2-no-confirm-window.json\`](results/bench-v2-no-confirm-window.json).
- **It helped, but it does not fully fix it: 1 of 4 \`blip\` runs still rolled back** (above). In that run treatment was already at
  3.3% errors vs 0.9% control *before* the burst (at 10% of 30 req/s the 60 s window holds ~200 treatment requests, so one failure
  moves the rate 0.5 pp). The burst added about one point, and the two breaching checks (18.7 s and 23.9 s after it started) both had
  20 s confirm windows that still overlapped the end of the 5 s burst. The general rule: a finished burst of length *b* can be counted
  by \`breach_for\` checks *i* seconds apart while (\`breach_for\` − 1) × *i* < \`confirm_window\` + *b*. The committed demo policy
  (5 s checks, \`breach_for: 2\`, 20 s) favours detection speed. With real traffic, more requests per window shrink the noise, and a
  longer \`breach_for\` closes the gap at the cost of slower rollbacks. We report this rather than tune again on the same four runs.
  Per-check confirm-window values are now written to the audit log (\`CHECK.confirm\`) so a run like this can be read back directly.
- **Product bug found by this benchmark and fixed:** Flagsmith delivers webhooks asynchronously, so the webhook for Tripwire's
  own rollback (0%) could arrive after a quick reset/resume to 10%. Tripwire read it as a human edit and paused. Fix: webhooks
  only trigger a re-check; the decision uses the live state read from Flagsmith (\`server.ts\` \`/hooks/flagsmith\`). The contaminated raw data is kept in [\`results/bench-v1-contaminated.json\`](results/bench-v1-contaminated.json).
`;
writeFileSync('EVAL.md', md);
console.log('\nwrote EVAL.md and results/bench.json');
