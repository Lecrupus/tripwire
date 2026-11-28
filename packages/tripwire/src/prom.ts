// Minimal Prometheus HTTP API client + turning a policy into an Observation.
import type { Observation, PerVariant } from './evaluate.ts';
import { renderQuery, type Policy } from './policy.ts';

export async function promScalar(baseUrl: string, query: string): Promise<number | null> {
  const url = `${baseUrl}/api/v1/query?query=${encodeURIComponent(query)}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`Prometheus ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const body: any = await res.json();
  const result = body?.data?.result ?? [];
  if (body?.data?.resultType === 'scalar') return toNum(result[1]);
  if (result.length === 0) return null;
  // Queries are expected to aggregate to one series; sum defensively if not.
  let sum = 0;
  for (const r of result) {
    const n = toNum(r.value?.[1]);
    if (n === null) return null;
    sum += n;
  }
  return sum;
}

function toNum(v: unknown): number | null {
  const n = Number(v);
  return Number.isFinite(n) ? n : null; // NaN (0/0) and Inf mean "no data"
}

export async function observe(baseUrl: string, policy: Policy, now = Date.now()): Promise<Observation> {
  const per = async (q: string, window = policy.window): Promise<PerVariant> => {
    const [control, treatment] = await Promise.all([
      promScalar(baseUrl, renderQuery(q, 'control', window)),
      promScalar(baseUrl, renderQuery(q, 'treatment', window)),
    ]);
    return { control, treatment };
  };
  const samples = await per(policy.sampleQuery);
  const guardrails: Record<string, PerVariant> = {};
  for (const g of policy.guardrails) guardrails[g.name] = await per(g.query);
  if (!policy.confirmWindow) return { ts: now, samples, guardrails };
  const confirm: Record<string, PerVariant> = {};
  for (const g of policy.guardrails) confirm[g.name] = await per(g.query, policy.confirmWindow);
  return { ts: now, samples, guardrails, confirm };
}
