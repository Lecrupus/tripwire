// Tripwire service: control loop + HTTP API + live UI + Flagsmith webhook receiver.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { loadConfig } from './config.ts';
import { Controller } from './controller.ts';
import { loadPolicy } from './policy.ts';
import { receiptText } from './receipt.ts';

const cfg = loadConfig();
const policy = loadPolicy(cfg.policyPath);
const ctl = new Controller(policy, cfg);
const UI = join(import.meta.dirname, '..', 'ui', 'index.html');

function send(res: ServerResponse, status: number, body: unknown, type = 'application/json') {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(type === 'application/json' ? JSON.stringify(body) : String(body));
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

function authorized(req: IncomingMessage): boolean {
  if (!cfg.adminToken) return true;
  return req.headers.authorization === `Bearer ${cfg.adminToken}`;
}

/** Flagsmith signs webhook bodies with HMAC-SHA256(secret, body) in X-Flagsmith-Signature. */
function validSignature(raw: string, sig: string | undefined): boolean {
  if (!cfg.webhookSecret) return true;
  if (!sig) return false;
  const want = createHmac('sha256', cfg.webhookSecret).update(raw).digest('hex');
  return want.length === sig.length && timingSafeEqual(Buffer.from(want), Buffer.from(sig));
}

function snapshot() {
  const s = ctl.state;
  return {
    policy: {
      flag: policy.flag,
      environment: policy.environment,
      ramp: policy.ramp,
      window: policy.window,
      checkIntervalMs: policy.checkIntervalMs,
      stepMinDurationMs: policy.stepMinDurationMs,
      minSamplesPerVariant: policy.minSamplesPerVariant,
      guardrails: policy.guardrails.map((g) => ({ name: g.name, maxAbsolute: g.maxAbsolute, maxDeltaVsControl: g.maxDeltaVsControl, breachFor: g.breachFor, onBreach: g.onBreach })),
    },
    state: s,
    decision: ctl.lastDecision,
    lastError: ctl.lastError,
    series: ctl.series.slice(-180),
    events: ctl.log.events.filter((e) => e.type !== 'CHECK').slice(-40).reverse(),
    links: { flagsmith: ctl.fs.dashboardLink(), faultInjection: Boolean(cfg.chaosUrl) },
    now: Date.now(),
  };
}

const actions: Record<string, (by: string, body: any) => Promise<void>> = {
  start: (by) => ctl.humanStart(by),
  approve: (by) => ctl.humanApprove(by),
  resume: (by) => ctl.humanResume(by),
  rollback: (by) => ctl.humanRollback(by),
  pause: (by) => ctl.humanPause(by),
  reset: (by) => ctl.humanReset(by),
  fault: (_by, body) => ctl.injectFault(String(body.mode ?? 'errors'), Number(body.rate ?? 0.2)),
};

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://x');
  try {
    if (req.method === 'GET' && url.pathname === '/') return send(res, 200, readFileSync(UI, 'utf8'), 'text/html; charset=utf-8');
    if (req.method === 'GET' && url.pathname === '/healthz') return send(res, 200, { ok: true, phase: ctl.state.phase, lastError: ctl.lastError });
    if (req.method === 'GET' && url.pathname === '/api/state') return send(res, 200, snapshot());
    if (req.method === 'GET' && url.pathname === '/api/events') {
      return send(res, 200, ctl.log.events.map((e) => JSON.stringify(e)).join('\n'), 'application/x-ndjson');
    }
    if (req.method === 'GET' && url.pathname.startsWith('/receipts/')) {
      const id = url.pathname.split('/')[2];
      const r = id === 'latest' ? ctl.state.receipts[0] : ctl.state.receipts.find((x) => String(x.verifiedAt) === id);
      return r ? send(res, 200, receiptText(r, ctl.fs.dashboardLink()), 'text/plain; charset=utf-8') : send(res, 404, { error: 'no such receipt' });
    }

    // Flagsmith environment webhook: a human changed the flag in the dashboard → pause, don't fight.
    if (req.method === 'POST' && url.pathname === '/hooks/flagsmith') {
      const raw = await readBody(req);
      if (!validSignature(raw, req.headers['x-flagsmith-signature'] as string | undefined)) {
        console.warn('[tripwire] rejected Flagsmith webhook: bad signature');
        return send(res, 401, { error: 'bad signature' });
      }
      const body = JSON.parse(raw);
      const st = body?.data?.new_state;
      if (body?.event_type !== 'FLAG_UPDATED' || !st || st.identity || st.feature_segment) return send(res, 200, { ignored: true });
      if (st.feature?.name !== policy.flag || st.environment?.name !== policy.environment) return send(res, 200, { ignored: true });
      const mv = (st.multivariate_feature_state_values ?? []).find((v: any) => String(v.multivariate_feature_option?.value) === policy.treatmentValue);
      const allocation = mv ? Number(mv.percentage_allocation) : null;
      const who = body.data.changed_by || 'someone';
      // Flagsmith delivers webhooks asynchronously (task processor), so a payload can be STALE:
      // e.g. the webhook for Tripwire's own rollback to 0% can arrive after Tripwire already resumed at 10%.
      // The payload is only a trigger + attribution; the decision uses the LIVE state read from Flagsmith.
      const paused = await ctl.serial(async () => {
        const live = await ctl.fs.read();
        return ctl.externalChange(live.treatmentAllocation, live.enabled, who, 'flagsmith-webhook');
      });
      console.log(`[tripwire] Flagsmith webhook: ${policy.flag} payload treatment=${allocation}% by ${who} → ${paused ? 'PAUSED (live state differs)' : 'live state matches expected'}`);
      return send(res, 200, { paused });
    }

    if (req.method === 'POST' && url.pathname.startsWith('/api/')) {
      const name = url.pathname.slice(5);
      const fn = actions[name];
      if (!fn) return send(res, 404, { error: 'unknown action' });
      if (!authorized(req)) return send(res, 401, { error: 'set Authorization: Bearer <TRIPWIRE_ADMIN_TOKEN>' });
      const body = JSON.parse((await readBody(req)) || '{}');
      await fn(String(body.by ?? 'ui'), body);
      return send(res, 200, snapshot());
    }
    send(res, 404, { error: 'not found' });
  } catch (e) {
    send(res, 409, { error: (e as Error).message });
  }
});

async function main() {
  // Flagsmith may still be booting when compose starts us: retry until the flag resolves.
  for (let i = 1; ; i++) {
    try {
      await ctl.init();
      break;
    } catch (e) {
      console.error(`[tripwire] init attempt ${i} failed: ${(e as Error).message}`);
      if (i >= 60) process.exit(1);
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
  ctl.start();
  server.listen(cfg.port, () => console.log(`[tripwire] watching "${policy.flag}" (${policy.environment}) · UI on :${cfg.port} · phase ${ctl.state.phase}`));
}

for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { ctl.stop(); server.close(); process.exit(0); });
main();
