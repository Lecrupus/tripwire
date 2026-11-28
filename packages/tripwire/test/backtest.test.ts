import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { backtest, parseTime } from '../src/backtest.ts';
import { parsePolicy } from '../src/policy.ts';

const policy = parsePolicy(`
flag: f
environment: e
ramp: [10]
check_interval: 5s
step_min_duration: 600s
window: 30s
sample_query: samples{variant="$VARIANT"}
min_samples_per_variant: 50
guardrails:
  - name: errors
    query: err{variant="$VARIANT"}
    max_delta_vs_control: 0.03
    breach_for: 2
    on_breach: rollback
`);

const T = 1_700_000_000_000;
const FAULT = T + 100_000;

/** A fake Prometheus /api/v1/query_range: treatment errors jump from 1% to 20% at FAULT. */
async function fakeProm() {
  const server = createServer((req, res) => {
    const u = new URL(req.url!, 'http://x');
    const q = u.searchParams.get('query')!;
    const [start, end, step] = [Number(u.searchParams.get('start')), Number(u.searchParams.get('end')), parseInt(u.searchParams.get('step')!)];
    const treatment = q.includes('"treatment"');
    const values: [number, string][] = [];
    for (let t = start; t <= end + 1e-9; t += step) {
      const ms = Math.round(t * 1000);
      const v = q.startsWith('samples') ? 500 : treatment && ms >= FAULT ? 0.2 : 0.01;
      values.push([t, String(v)]);
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ status: 'success', data: { resultType: 'matrix', result: [{ metric: {}, values }] } }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => server.close() };
}

test('backtest replays evaluate() over past data: warm-up, then rollback on the 2nd breaching check', async () => {
  const prom = await fakeProm();
  try {
    const r = await backtest(prom.url, policy, T, T + 200_000);
    assert.equal(r.checks, 41);
    assert.equal(r.timeline[0].action, 'INSUFFICIENT_DATA'); // warm-up: the 30s window may hold pre-start data
    assert.equal(r.actions[0].action, 'ROLLBACK');
    assert.equal(r.actions[0].ts, FAULT + 5_000); // breach at FAULT (1/2), confirmed 5s later (2/2)
    assert.match(r.actions[0].reason, /Δ vs control 0\.1900 > 0\.03/);
    // The fake fault never ends. After each would-be rollback the replay re-arms as if a human resumed:
    // 30s warm-up, then two breaching checks → the next action 35s later.
    assert.deepEqual(r.actions.map((a) => (a.ts - FAULT) / 1000), [5, 40, 75]);
  } finally {
    prom.close();
  }
});

test('backtest on healthy data takes no action', async () => {
  const prom = await fakeProm();
  try {
    const r = await backtest(prom.url, policy, T, FAULT - 5_000);
    assert.equal(r.actions.length, 0);
    assert.ok((r.counts.HEALTHY ?? 0) > 0);
  } finally {
    prom.close();
  }
});

test('parseTime: relative, now, ISO, epoch', () => {
  const now = 1_000_000_000;
  assert.equal(parseTime('-30m', now), now - 30 * 60_000);
  assert.equal(parseTime('-2h', now), now - 2 * 3_600_000);
  assert.equal(parseTime('now', now), now);
  assert.equal(parseTime('2026-11-28T00:00:00Z'), Date.parse('2026-11-28T00:00:00Z'));
  assert.equal(parseTime('1795831599841'), 1795831599841);
  assert.throws(() => parseTime('yesterday'), /can't read time/);
});
