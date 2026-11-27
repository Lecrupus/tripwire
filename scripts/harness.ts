// Shared helpers for prove.ts and bench.ts: talk to the running compose stack from the host.
import { execFileSync } from 'node:child_process';

export const TRIPWIRE = process.env.TRIPWIRE_URL ?? 'http://localhost:7070';
export const CLINICQ = process.env.CLINICQ_URL ?? 'http://localhost:3000';
export const PROM = process.env.PROMETHEUS_URL ?? 'http://localhost:9090';
export const FLAGSMITH = process.env.FLAGSMITH_URL ?? 'http://localhost:8000/api/v1';

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const now = () => Date.now();

export function bootstrap(): any {
  const raw = execFileSync('docker', ['compose', 'exec', '-T', 'tripwire', 'cat', '/config/bootstrap.json'], {
    encoding: 'utf8',
    env: { ...process.env, MSYS_NO_PATHCONV: '1' },
  });
  return JSON.parse(raw);
}

export async function tw(action: string, body: Record<string, unknown> = {}): Promise<any> {
  const res = await fetch(`${TRIPWIRE}/api/${action}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(process.env.TRIPWIRE_ADMIN_TOKEN ? { authorization: `Bearer ${process.env.TRIPWIRE_ADMIN_TOKEN}` } : {}) },
    body: JSON.stringify({ by: 'harness', ...body }),
  });
  const j = await res.json();
  if (!res.ok) throw new Error(`${action}: ${j.error}`);
  return j;
}

export async function state(): Promise<any> {
  return (await fetch(`${TRIPWIRE}/api/state`)).json();
}

export async function chaos(mode: 'off' | 'errors' | 'latency', rate = 0): Promise<void> {
  const res = await fetch(`${CLINICQ}/admin/chaos`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(process.env.CHAOS_TOKEN ? { authorization: `Bearer ${process.env.CHAOS_TOKEN}` } : {}) },
    body: JSON.stringify({ mode, rate }),
  });
  if (!res.ok) throw new Error(`chaos ${res.status}`);
}

export async function prom(query: string, atMs?: number): Promise<number | null> {
  const t = atMs ? `&time=${(atMs / 1000).toFixed(3)}` : '';
  const j: any = await (await fetch(`${PROM}/api/v1/query?query=${encodeURIComponent(query)}${t}`)).json();
  const v = Number(j?.data?.result?.[0]?.value?.[1]);
  return Number.isFinite(v) ? v : null;
}

export async function promRange(query: string, startMs: number, endMs: number, stepS = 5): Promise<[number, number][]> {
  const u = `${PROM}/api/v1/query_range?query=${encodeURIComponent(query)}&start=${startMs / 1000}&end=${endMs / 1000}&step=${stepS}`;
  const j: any = await (await fetch(u)).json();
  return (j?.data?.result?.[0]?.values ?? []).map(([t, v]: [number, string]) => [t * 1000, Number(v)] as [number, number]).filter(([, v]: [number, number]) => Number.isFinite(v));
}

export async function flagsmithAllocation(boot: any): Promise<number> {
  const h = { Authorization: `Api-Key ${boot.masterApiKey}` };
  const fs: any = await (await fetch(`${FLAGSMITH}/environments/${boot.environmentKey}/featurestates/?feature=${boot.featureId}`, { headers: h })).json();
  const st = fs.results.find((r: any) => r.identity === null && r.feature_segment === null);
  return Number(st.multivariate_feature_state_values[0]?.percentage_allocation ?? 0);
}

export async function flagsmithUnhealthy(boot: any): Promise<boolean> {
  const h = { Authorization: `Api-Key ${boot.masterApiKey}` };
  const ev: any[] = await (await fetch(`${FLAGSMITH}/projects/${boot.projectId}/feature-health/events/`, { headers: h })).json();
  return ev.some((e) => e.feature === boot.featureId && e.type === 'UNHEALTHY');
}

/** Reset to IDLE/0%, heal the app, start a guarded rollout at step 1 and wait out the warm-up. */
export async function freshRollout(log = console.log): Promise<number> {
  await chaos('off');
  const s = await state();
  if (s.state.phase !== 'IDLE') await tw('reset');
  await tw('start');
  const started = now();
  const warm = (await state()).policy;
  log(`  rollout started at ${warm.ramp[0]}%, warming up…`);
  // wait until the controller is actually evaluating (warm-up over + enough samples)
  for (let i = 0; i < 60; i++) {
    await sleep(5000);
    const d = (await state()).decision;
    if (d && d.action !== 'INSUFFICIENT_DATA' && d.action !== 'NONE') break;
  }
  return started;
}

export async function waitFor(pred: (s: any) => boolean, timeoutMs: number, pollMs = 1000): Promise<{ ok: boolean; s: any; at: number }> {
  const end = now() + timeoutMs;
  let s: any;
  while (now() < end) {
    s = await state();
    if (pred(s)) return { ok: true, s, at: now() };
    await sleep(pollMs);
  }
  return { ok: false, s, at: now() };
}
