// Reuse proof: the second app (Python pharmacy service, flag fast_refill) guarded by a second
// Tripwire configured only by examples/pharmacy/tripwire.pharmacy.yaml.
//   docker compose --profile second-app up -d && node scripts/prove-reuse.ts
// Checks: rollout starts → healthy checks → fault → automatic rollback → Flagsmith reads 0% and
// shows fast_refill Unhealthy in Feature Health. ClinicQ's Tripwire is untouched throughout.
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const TW = 'http://localhost:7071';
const MAIN = 'http://localhost:7070';
const t0 = Date.now();
const log = (ok: boolean, what: string) => console.log(`${ok ? 'PASS' : 'FAIL'}  ${((Date.now() - t0) / 1000).toFixed(0).padStart(4)}s  ${what}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const post = (base: string, path: string, body: unknown = {}) =>
  fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
const state = async (base = TW) => (await (await fetch(base + '/api/state')).json()) as any;
async function waitFor(what: string, cond: (s: any) => boolean, ms: number) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const s = await state();
    if (cond(s)) return s;
    await sleep(2000);
  }
  throw new Error(`timed out waiting for ${what}`);
}
// Flagsmith admin API, with the key bootstrap wrote into the shared config volume.
const cfg = JSON.parse(execFileSync('docker', ['compose', 'exec', '-T', 'tripwire-pharmacy', 'cat', '/config/bootstrap.json']).toString());
const fs = async (path: string) => (await fetch(`http://localhost:8000/api/v1${path}`, { headers: { Authorization: `Api-Key ${cfg.masterApiKey}` } })).json() as any;

let failures = 0;
const check = (ok: boolean, what: string) => { log(ok, what); if (!ok) failures++; };

const mainBefore = (await state(MAIN)).state.phase;
await post(TW, '/api/fault', { mode: 'off' });
await post(TW, '/api/reset', { by: 'prove-reuse' });
await post(TW, '/api/start', { by: 'prove-reuse' });
let s = await waitFor('healthy checks at 10%', (x) => x.decision?.action === 'HEALTHY', 150_000);
check(s.state.expectedAllocation === 10, `second Tripwire ramped fast_refill to 10% and sees HEALTHY (${s.decision.reason})`);

await post(TW, '/api/fault', { mode: 'errors', rate: 0.2 });
const faultAt = Date.now();
s = await waitFor('rollback', (x) => x.state.phase === 'ROLLED_BACK' && x.state.pendingAllocation === null, 120_000);
const r = s.state.receipts[0];
check(true, `rolled back automatically ${((r.verifiedAt - faultAt) / 1000).toFixed(1)}s after the fault: ${r.reason ?? s.state.lastReason}`);

const feats = await fs(`/projects/${cfg.projectId}/features/?search=fast_refill`);
const feature = feats.results.find((f: any) => f.name === 'fast_refill');
const envs = await fs(`/environments/${cfg.environmentKey}/featurestates/?feature=${feature.id}`);
const mv = envs.results[0].multivariate_feature_state_values.find((v: any) => v.percentage_allocation !== undefined);
check(mv.percentage_allocation === 0, `Flagsmith reads fast_refill treatment allocation = ${mv.percentage_allocation}%`);
const health = await fs(`/projects/${cfg.projectId}/feature-health/events/`);
check(health.some((e: any) => e.feature === feature.id && e.type === 'UNHEALTHY'), 'Flagsmith Feature Health marks fast_refill Unhealthy');
check((await state(MAIN)).state.phase === mainBefore, `ClinicQ's Tripwire untouched (still ${mainBefore})`);

await post(TW, '/api/fault', { mode: 'off' });
console.log(failures ? `\n${failures} check(s) FAILED` : '\nALL PASS: same Tripwire image, second app, only a new policy file');
process.exit(failures ? 1 : 0);
