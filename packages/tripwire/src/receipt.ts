// The rollback receipt: what broke, the evidence, what Tripwire did, how to undo it.
import type { Receipt } from './state.ts';

const pct = (v: number | null) => (v === null ? 'n/a' : `${(v * 100).toFixed(1)}%`);
const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
const time = (ts: number) => new Date(ts).toISOString().slice(11, 19) + ' UTC';

export function receiptText(r: Receipt, dashboardLink?: string): string {
  const delta = r.control !== null && r.treatment !== null ? ` (Δ ${((r.treatment - r.control) * 100).toFixed(1)}pp)` : '';
  const lines = [
    `TRIPWIRE ROLLBACK · ${r.flag} · ${r.environment}`,
    `Breach:    ${r.guardrail}: treatment ${pct(r.treatment)} vs control ${pct(r.control)}${delta}`,
    `Rule:      ${r.reason}`,
    `Exposure:  ${r.allocationBefore}% of users on treatment` + (r.treatmentRequestsInWindow !== null ? ` · ~${Math.round(r.treatmentRequestsInWindow)} treatment requests in the last window` : ''),
    `Speed:     ${secs(r.detectToOffMs)} from first bad check to flag off` + (r.faultToOffMs !== null ? ` · ${secs(r.faultToOffMs)} from fault injection` : ''),
    `Action:    treatment allocation ${r.allocationBefore}% → 0% (verified by read-back at ${time(r.verifiedAt)})`,
    `Flagsmith: feature marked Unhealthy (Feature Health)` + (dashboardLink ? ` · ${dashboardLink}` : ''),
    `Undo:      ${r.undo}  (a human decides)`,
  ];
  return lines.join('\n');
}

/** Post to a Discord-compatible webhook (Slack works with the same JSON via `text`). */
export async function notify(webhookUrl: string | undefined, text: string): Promise<{ ok: boolean; detail: string }> {
  if (!webhookUrl) return { ok: false, detail: 'no webhook configured (set NOTIFY_WEBHOOK_URL)' };
  try {
    const res = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: '```\n' + text + '\n```', text: '```\n' + text + '\n```' }),
      signal: AbortSignal.timeout(5000),
    });
    return { ok: res.ok, detail: `HTTP ${res.status}` };
  } catch (e) {
    return { ok: false, detail: String((e as Error).message) };
  }
}
