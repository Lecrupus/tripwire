// Runtime configuration: environment variables, optionally filled from the
// bootstrap file that `docker compose up` writes (see scripts/bootstrap.ts).
import { existsSync, readFileSync } from 'node:fs';

export interface Config {
  policyPath: string;
  statePath: string;
  port: number;
  prometheusUrl: string;
  flagsmithApiUrl: string;
  flagsmithDashboardUrl: string;
  flagsmithApiKey: string;
  environmentKey: string;
  projectId: number;
  healthWebhookUrl?: string;
  webhookSecret?: string;
  notifyWebhookUrl?: string;
  /** Where "Inject failure" sends chaos commands (the sample app). Optional. */
  chaosUrl?: string;
  chaosToken?: string;
  /** If set, write actions (approve/resume/...) need `Authorization: Bearer <token>`. */
  adminToken?: string;
  publicUrl: string;
}

export function loadConfig(env = process.env): Config {
  const bootPath = env.TRIPWIRE_BOOTSTRAP ?? '/config/bootstrap.json';
  const boot: Record<string, any> = existsSync(bootPath) ? JSON.parse(readFileSync(bootPath, 'utf8')) : {};
  const pick = (k: string, bk: string) => env[k] || boot[bk];
  const need = (k: string, bk: string) => {
    const v = pick(k, bk);
    if (!v) throw new Error(`missing ${k} (env) or "${bk}" in ${bootPath}`);
    return String(v);
  };
  return {
    policyPath: env.TRIPWIRE_POLICY ?? 'tripwire.yaml',
    statePath: env.TRIPWIRE_STATE ?? '.tripwire/events.jsonl',
    port: Number(env.PORT ?? 7070),
    prometheusUrl: env.PROMETHEUS_URL ?? 'http://localhost:9090',
    flagsmithApiUrl: need('FLAGSMITH_API_URL', 'apiUrl'),
    flagsmithDashboardUrl: env.FLAGSMITH_DASHBOARD_URL ?? 'http://localhost:8000',
    flagsmithApiKey: need('FLAGSMITH_API_KEY', 'masterApiKey'),
    environmentKey: need('FLAGSMITH_ENVIRONMENT_KEY', 'environmentKey'),
    projectId: Number(need('FLAGSMITH_PROJECT_ID', 'projectId')),
    healthWebhookUrl: pick('FLAGSMITH_HEALTH_WEBHOOK_URL', 'healthWebhookUrl'),
    webhookSecret: pick('FLAGSMITH_WEBHOOK_SECRET', 'webhookSecret'),
    notifyWebhookUrl: env.NOTIFY_WEBHOOK_URL || undefined,
    chaosUrl: env.CHAOS_URL || undefined,
    chaosToken: env.CHAOS_TOKEN || undefined,
    adminToken: env.TRIPWIRE_ADMIN_TOKEN || undefined,
    publicUrl: env.TRIPWIRE_PUBLIC_URL ?? 'http://localhost:7070',
  };
}
