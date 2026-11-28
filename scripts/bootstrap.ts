// One-shot, idempotent setup of a fresh self-hosted Flagsmith for the demo.
// Runs as the `bootstrap` service in docker compose (no dependencies, plain fetch).
// Creates: admin user → organisation → project → environment → multivariate flag
//          → organisation master API key → Feature Health "Webhook" provider
//          → environment webhook pointing at Tripwire (signed with a random secret).
// Writes everything Tripwire and ClinicQ need to /config/bootstrap.json.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';

const API = process.env.FLAGSMITH_API_URL ?? 'http://localhost:8000/api/v1';
const OUT = process.env.TRIPWIRE_BOOTSTRAP ?? '/config/bootstrap.json';
const EMAIL = process.env.FLAGSMITH_ADMIN_EMAIL ?? 'admin@clinicq.local';
const PASSWORD = process.env.FLAGSMITH_ADMIN_PASSWORD ?? 'change-me-Tripwire-2026';
const ORG = 'ClinicQ Hospital';
const PROJECT = 'ClinicQ';
const ENV = 'production';
const FLAG = 'one_tap_booking';
const TRIPWIRE_HOOK = process.env.TRIPWIRE_HOOK_URL ?? 'http://tripwire.internal:7070/hooks/flagsmith';

let auth = '';
async function call<T = any>(method: string, path: string, body?: unknown, ok404 = false): Promise<T> {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(auth ? { Authorization: auth } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (ok404 && res.status === 404) return null as T;
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${text.slice(0, 300)}`);
  return (text ? JSON.parse(text) : {}) as T;
}
const results = <T>(r: any): T[] => (Array.isArray(r) ? r : r.results);

async function waitForFlagsmith() {
  const health = API.replace(/\/api\/v1\/?$/, '') + '/health/liveness/';
  for (let i = 0; i < 120; i++) {
    try {
      if ((await fetch(health)).ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error('Flagsmith did not come up');
}

async function main() {
  await waitForFlagsmith();

  if (existsSync(OUT)) {
    const prev = JSON.parse(readFileSync(OUT, 'utf8'));
    const res = await fetch(`${API}/projects/${prev.projectId}/`, { headers: { Authorization: `Api-Key ${prev.masterApiKey}` } });
    if (res.ok) {
      console.log(`[bootstrap] already configured (${OUT}), nothing to do`);
      return;
    }
    console.log('[bootstrap] previous config is stale, re-creating');
  }

  // 1. Admin user: sign up, or log in if it exists.
  let token: string | undefined;
  try {
    token = (await call('POST', '/auth/users/', { email: EMAIL, password: PASSWORD, re_password: PASSWORD, first_name: 'Clinic', last_name: 'Admin' })).key;
  } catch {
    token = (await call('POST', '/auth/login/', { email: EMAIL, password: PASSWORD })).key;
  }
  auth = `Token ${token}`;

  // 2. Organisation / project / environment (find-or-create).
  const org = results<any>(await call('GET', '/organisations/')).find((o) => o.name === ORG) ?? (await call('POST', '/organisations/', { name: ORG }));
  const project = results<any>(await call('GET', `/projects/?organisation=${org.id}`)).find((p) => p.name === PROJECT) ?? (await call('POST', '/projects/', { name: PROJECT, organisation: org.id }));
  const env = results<any>(await call('GET', `/environments/?project=${project.id}`)).find((e) => e.name === ENV) ?? (await call('POST', '/environments/', { name: ENV, project: project.id }));

  // 3. Multivariate flags: value "control" by default, option "treatment" starting at 0%.
  //    fast_refill belongs to the second sample service (examples/pharmacy, compose profile "second-app").
  const mvFlag = async (name: string, description: string) =>
    results<any>(await call('GET', `/projects/${project.id}/features/?search=${name}`)).find((f) => f.name === name) ??
    (await call('POST', `/projects/${project.id}/features/`, {
      name,
      type: 'MULTIVARIATE',
      initial_value: 'control',
      default_enabled: true,
      description,
      multivariate_options: [{ type: 'unicode', string_value: 'treatment', default_percentage_allocation: 0 }],
    }));
  const feature = await mvFlag(FLAG, 'One-tap appointment booking (new flow). Guarded by Tripwire: do not widen by hand.');
  await mvFlag('fast_refill', 'Pharmacy: skip the pharmacist queue for repeat prescriptions (new flow). Guarded by a second Tripwire.');

  // 4. Organisation master API key for Tripwire (Authorization: Api-Key ...).
  const key = await call('POST', `/organisations/${org.id}/master-api-keys/`, { name: `tripwire-${Date.now()}`, is_admin: true });

  // 5. Feature Health provider: Tripwire reports (un)healthy through this signed webhook URL.
  let providers = await call<any[]>('GET', `/projects/${project.id}/feature-health/providers/`);
  if (!providers.some((p) => p.name === 'Webhook')) {
    await call('POST', `/projects/${project.id}/feature-health/providers/`, { name: 'Webhook' });
    providers = await call<any[]>('GET', `/projects/${project.id}/feature-health/providers/`);
  }
  const healthWebhookUrl = providers.find((p) => p.name === 'Webhook').webhook_url;

  // 6. Environment webhook: Flagsmith tells Tripwire when a human changes the flag.
  const secret = randomBytes(24).toString('hex');
  const hooks = results<any>(await call('GET', `/environments/${env.api_key}/webhooks/`));
  for (const h of hooks.filter((h) => h.url === TRIPWIRE_HOOK)) await call('DELETE', `/environments/${env.api_key}/webhooks/${h.id}/`);
  await call('POST', `/environments/${env.api_key}/webhooks/`, { url: TRIPWIRE_HOOK, enabled: true, secret });

  // 7. "Flagsmith on Flagsmith": the self-hosted dashboard gates its Feature Health UI behind
  //    its own `feature_health` flag. Serve that flag from this instance (fixed env key, see compose).
  const fofKey = process.env.FOF_ENVIRONMENT_KEY ?? 'tripwireDashboardFlags';
  //    (Self-hosted free plan = one project, so this lives in its own environment of the same project.)
  const fofEnvs = results<any>(await call('GET', `/environments/?project=${project.id}`));
  if (!fofEnvs.some((e) => e.api_key === fofKey)) await call('POST', '/environments/', { name: 'flagsmith-dashboard', project: project.id, api_key: fofKey });
  const fofFeatures = results<any>(await call('GET', `/projects/${project.id}/features/?search=feature_health`));
  if (!fofFeatures.some((f) => f.name === 'feature_health')) {
    await call('POST', `/projects/${project.id}/features/`, { name: 'feature_health', default_enabled: true, description: 'Flagsmith on Flagsmith: turns on the Feature Health UI in this self-hosted dashboard. Not used by ClinicQ.' });
  }

  const out = {
    apiUrl: API,
    organisationId: org.id,
    projectId: project.id,
    environmentKey: env.api_key,
    featureId: feature.id,
    masterApiKey: key.key,
    healthWebhookUrl,
    webhookSecret: secret,
    adminEmail: EMAIL,
  };
  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, JSON.stringify(out, null, 2));
  console.log(`[bootstrap] done: project ${project.id}, environment ${env.api_key}, flag ${FLAG} (#${feature.id})`);
  console.log(`[bootstrap] Flagsmith dashboard: http://localhost:8000  login ${EMAIL} / (FLAGSMITH_ADMIN_PASSWORD)`);
}

main().catch((e) => {
  console.error('[bootstrap] failed:', e.message);
  process.exit(1);
});
