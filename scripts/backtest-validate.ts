// Does `tripwire backtest` reproduce what the live controller actually did?
// For every benchmark run in results/bench.json: replay the policy over that run's Prometheus data
// (from the moment the run's rollout started, as recorded in Tripwire's own audit log) and compare the
// first would-be action with the live outcome. Writes results/backtest-validation.json.
//   node scripts/backtest-validate.ts
import { readFileSync, writeFileSync } from 'node:fs';
import { backtest } from '../packages/tripwire/src/backtest.ts';
import { loadPolicy } from '../packages/tripwire/src/policy.ts';

const PROM = process.env.PROMETHEUS_URL ?? 'http://localhost:9090';
const TRIPWIRE = process.env.TRIPWIRE_URL ?? 'http://localhost:7070';
const policy = loadPolicy('tripwire.yaml');
const { runs } = JSON.parse(readFileSync('results/bench.json', 'utf8'));
const events: any[] = (await (await fetch(`${TRIPWIRE}/api/events`)).text()).trim().split('\n').map((l) => JSON.parse(l));
const starts = events.filter((e) => ['STARTED', 'RESUMED', 'APPROVED'].includes(e.type)).map((e) => e.ts);
const resets = events.filter((e) => e.type === 'RESET').map((e) => e.ts);

const rows = [];
for (const r of runs) {
  const start = Math.max(...starts.filter((t) => t <= r.faultAt)); // this run's rollout start
  const nextReset = resets.find((t) => t > r.faultAt) ?? r.faultAt + 150_000;
  // Action runs: up to one check interval past the live decision (the replay grid can land up to 5 s later).
  // No-action runs: until the harness reset the rollout for the next run.
  const end = r.outcomeAt ? r.outcomeAt + policy.checkIntervalMs : nextReset;
  const bt = await backtest(PROM, policy, start, end);
  const first = bt.actions[0];
  const btOutcome = first ? first.action : 'NONE';
  rows.push({
    scenario: r.scenario,
    live: r.outcome,
    backtest: btOutcome,
    agree: btOutcome === r.outcome,
    liveActionAt: r.outcomeAt,
    backtestActionAt: first?.ts ?? null,
    diffS: first && r.outcomeAt ? Math.round((first.ts - r.outcomeAt) / 100) / 10 : null,
  });
  const last = rows[rows.length - 1];
  console.log(`${r.scenario.padEnd(10)} live ${r.outcome.padEnd(8)} backtest ${btOutcome.padEnd(8)} ${last.agree ? '✓' : '✗'}${last.diffS !== null ? `  Δt ${last.diffS}s` : ''}`);
}
const agree = rows.filter((x) => x.agree).length;
const diffs = rows.map((x) => x.diffS).filter((x): x is number => x !== null).map(Math.abs).sort((a, b) => a - b);
const summary = { runs: rows.length, agree, medianAbsTimingDiffS: diffs.length ? diffs[Math.floor(diffs.length / 2)] : null, maxAbsTimingDiffS: diffs.at(-1) ?? null };
writeFileSync('results/backtest-validation.json', JSON.stringify({ generatedAt: new Date().toISOString(), summary, rows }, null, 2));
console.log(`\nbacktest agrees with the live decision in ${agree}/${rows.length} runs · |Δt| median ${summary.medianAbsTimingDiffS}s, max ${summary.maxAbsTimingDiffS}s`);
