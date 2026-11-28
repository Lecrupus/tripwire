#!/usr/bin/env node
// tripwire CLI
//   tripwire status                    phase, allocation, last decision
//   tripwire start|approve|resume|rollback|pause|reset [--by name]
//   tripwire receipt                   print the latest rollback receipt
//   tripwire gate <flag> [--env name]  CI gate: exit 1 if Flagsmith Feature Health says the flag is Unhealthy
//   tripwire backtest [--from -30m] [--to now] [--policy tripwire.yaml] [--json]
//                                      replay the policy over past Prometheus data; writes nothing
//
// The gate talks to Flagsmith directly (not to the Tripwire service), so CI does not need
// network access to Tripwire: FLAGSMITH_API_URL, FLAGSMITH_API_KEY, FLAGSMITH_PROJECT_ID.
// backtest needs only Prometheus (PROMETHEUS_URL, default http://localhost:9090) and the policy file.
import { argv, env, exit } from 'node:process';
import { backtest, parseTime } from './backtest.ts';
import { loadPolicy } from './policy.ts';

const base = env.TRIPWIRE_URL ?? 'http://localhost:7070';
const [cmd = 'status', ...rest] = argv.slice(2);
const flag = (name: string) => {
  const i = rest.indexOf(`--${name}`);
  return i >= 0 ? rest[i + 1] : undefined;
};
const by = flag('by') ?? env.USER ?? env.USERNAME ?? 'cli';

async function api(path: string, method = 'GET', body?: unknown) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(env.TRIPWIRE_ADMIN_TOKEN ? { authorization: `Bearer ${env.TRIPWIRE_ADMIN_TOKEN}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) {
    console.error(`✗ ${JSON.parse(text).error ?? text}`);
    exit(1);
  }
  return text.startsWith('{') ? JSON.parse(text) : text;
}

function printStatus(s: any) {
  const st = s.state;
  const step = st.stepIndex >= 0 ? `step ${st.stepIndex + 1}/${s.policy.ramp.length}` : 'not started';
  console.log(`${s.policy.flag} · ${s.policy.environment}`);
  console.log(`  phase       ${st.phase}  (${step}, ramp ${s.policy.ramp.join('→')}%)`);
  console.log(`  treatment   ${st.expectedAllocation}%${st.pendingAllocation !== null ? ` (pending ${st.pendingAllocation}%)` : ''}`);
  console.log(`  last check  ${s.decision?.action ?? '-'}: ${s.decision?.reason ?? st.lastReason}`);
  for (const r of s.decision?.results ?? []) {
    console.log(`    ${r.breachedNow ? '✗' : '✓'} ${r.name.padEnd(20)} control=${fmt(r.control)} treatment=${fmt(r.treatment)} streak=${r.streak}/${r.breachFor}`);
  }
  if (st.receipts[0]) console.log(`  last receipt ${new Date(st.receipts[0].verifiedAt).toISOString()} (tripwire receipt)`);
}
const fmt = (n: number | null) => (n === null ? 'n/a' : n.toFixed(4));

async function gate(flagName: string | undefined) {
  if (!flagName) {
    console.error('usage: tripwire gate <flag> [--env <environment-name>]');
    exit(2);
  }
  const apiUrl = env.FLAGSMITH_API_URL ?? 'http://localhost:8000/api/v1';
  const key = env.FLAGSMITH_API_KEY;
  const project = env.FLAGSMITH_PROJECT_ID;
  if (!key || !project) {
    console.error('gate needs FLAGSMITH_API_KEY and FLAGSMITH_PROJECT_ID');
    exit(2);
  }
  const h = { Authorization: `Api-Key ${key}` };
  const feats: any = await (await fetch(`${apiUrl}/projects/${project}/features/?search=${encodeURIComponent(flagName)}`, { headers: h })).json();
  const f = feats.results?.find((x: any) => x.name === flagName);
  if (!f) {
    console.error(`✗ flag ${flagName} not found`);
    exit(2);
  }
  const events: any[] = await (await fetch(`${apiUrl}/projects/${project}/feature-health/events/`, { headers: h })).json();
  const bad = events.filter((e) => e.feature === f.id && e.type === 'UNHEALTHY');
  if (bad.length) {
    console.error(`✗ ${flagName} is UNHEALTHY in Flagsmith Feature Health (${bad.length} event(s)):`);
    for (const e of bad) for (const t of e.reason?.text_blocks ?? []) console.error(`    ${t.title ?? ''}: ${t.text}`);
    exit(1);
  }
  console.log(`✓ ${flagName} is healthy in Flagsmith Feature Health`);
}

switch (cmd) {
  case 'status':
    printStatus(await api('/api/state'));
    break;
  case 'start':
  case 'approve':
  case 'resume':
  case 'rollback':
  case 'pause':
  case 'reset':
    printStatus(await api(`/api/${cmd}`, 'POST', { by: `${by} (cli)` }));
    break;
  case 'receipt':
    console.log(await api('/receipts/latest'));
    break;
  case 'gate':
    await gate(rest.find((a) => !a.startsWith('--')));
    break;
  case 'backtest': {
    const policy = loadPolicy(flag('policy') ?? env.TRIPWIRE_POLICY ?? 'tripwire.yaml');
    const from = parseTime(flag('from') ?? '-30m');
    const to = parseTime(flag('to') ?? 'now');
    const r = await backtest(env.PROMETHEUS_URL ?? 'http://localhost:9090', policy, from, to);
    if (rest.includes('--json')) {
      console.log(JSON.stringify(r, null, 2));
      break;
    }
    const t = (ms: number) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19) + 'Z';
    console.log(`backtest ${policy.flag} · ${t(from)} → ${t(to)} · ${r.checks} checks every ${r.stepMs / 1000}s · nothing written to Flagsmith`);
    console.log(`assumes a rollout started at ${t(from)}; after each would-be action it re-arms as if a human resumed\n`);
    for (const e of r.timeline) console.log(`  ${t(e.ts)}  ${e.action.padEnd(17)} ${e.reason}`);
    console.log(`\n  checks: ${Object.entries(r.counts).map(([k, v]) => `${k} ${v}`).join(' · ')}`);
    console.log(r.actions.length ? `  would have acted ${r.actions.length}×: ${r.actions.map((a) => `${a.action} at ${t(a.ts)}`).join(', ')}` : '  would not have acted');
    break;
  }
  default:
    console.log('usage: tripwire status|start|approve|resume|rollback|pause|reset|receipt|gate <flag>|backtest');
    exit(2);
}
