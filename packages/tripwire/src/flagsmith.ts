// Thin client for the self-hosted Flagsmith Admin API.
// Routes verified against Flagsmith's OpenAPI spec and source (see docs/flagsmith-api-notes.md):
//   GET  /api/v1/projects/{p}/features/?search=           find the flag + its multivariate options
//   GET  /api/v1/environments/{envKey}/featurestates/?feature=   environment-level state
//   PUT  /api/v1/environments/{envKey}/featurestates/{id}/       change MV % allocation
//        (PATCH on this route silently ignores multivariate_feature_state_values, so we PUT
//         and ALWAYS verify by reading the value back)
//   POST /api/v1/feature-health/{signed-path}                     Feature Health webhook provider
//   GET  /api/v1/projects/{p}/feature-health/events/              current health per feature

export interface FlagsmithConfig {
  apiUrl: string; // e.g. http://flagsmith:8000/api/v1
  apiKey: string; // organisation master API key (Authorization: Api-Key ...)
  environmentKey: string;
  projectId: number;
  healthWebhookUrl?: string;
  dashboardUrl?: string; // browser-facing, e.g. http://localhost:8000
}

export interface MvValue {
  id: number;
  multivariate_feature_option: number;
  percentage_allocation: number;
}

export interface FlagState {
  featureStateId: number;
  enabled: boolean;
  treatmentAllocation: number;
  mv: MvValue[];
}

export class FlagsmithClient {
  readonly cfg: FlagsmithConfig;
  featureId = 0;
  treatmentOptionId = 0;
  featureStateId = 0;
  environmentId = 0;

  constructor(cfg: FlagsmithConfig) {
    this.cfg = cfg;
  }

  private async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetch(`${this.cfg.apiUrl}${path}`, {
      method,
      headers: { Authorization: `Api-Key ${this.cfg.apiKey}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(8000),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`Flagsmith ${method} ${path} → ${res.status}: ${text.slice(0, 300)}`);
    return (text ? JSON.parse(text) : {}) as T;
  }

  /** Look up the ids we need once. Fails loudly if the flag isn't multivariate with the treatment option. */
  async resolve(flag: string, treatmentValue: string): Promise<void> {
    const list = await this.call<{ results: any[] }>('GET', `/projects/${this.cfg.projectId}/features/?search=${encodeURIComponent(flag)}`);
    const feature = list.results.find((f) => f.name === flag);
    if (!feature) throw new Error(`flag "${flag}" not found in project ${this.cfg.projectId}`);
    const opt = (feature.multivariate_options ?? []).find((o: any) => String(o.string_value ?? o.integer_value ?? o.boolean_value) === treatmentValue);
    if (!opt) throw new Error(`flag "${flag}" has no multivariate option with value "${treatmentValue}"`);
    this.featureId = feature.id;
    this.treatmentOptionId = opt.id;
    const fs = await this.call<{ results: any[] }>('GET', `/environments/${this.cfg.environmentKey}/featurestates/?feature=${feature.id}`);
    const envState = fs.results.find((r) => r.identity === null && r.feature_segment === null);
    if (!envState) throw new Error(`no environment feature state for "${flag}"`);
    this.featureStateId = envState.id;
    this.environmentId = envState.environment;
  }

  async read(): Promise<FlagState> {
    const fs = await this.call<any>('GET', `/environments/${this.cfg.environmentKey}/featurestates/${this.featureStateId}/`);
    const mv: MvValue[] = fs.multivariate_feature_state_values ?? [];
    const t = mv.find((v) => v.multivariate_feature_option === this.treatmentOptionId);
    return { featureStateId: fs.id, enabled: fs.enabled, treatmentAllocation: t ? Number(t.percentage_allocation) : 0, mv };
  }

  /**
   * Set the treatment allocation and keep the flag enabled (everyone else gets control).
   * Returns only after a read-back confirms the new value. Idempotent.
   */
  async setTreatmentAllocation(pct: number, maxAttempts = 3): Promise<{ readBack: number; attempts: number }> {
    let last = -1;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const cur = await this.read();
      if (cur.treatmentAllocation === pct && cur.enabled) return { readBack: pct, attempts: attempt };
      const mv = cur.mv.map((v) => ({
        id: v.id,
        multivariate_feature_option: v.multivariate_feature_option,
        percentage_allocation: v.multivariate_feature_option === this.treatmentOptionId ? pct : v.percentage_allocation,
      }));
      await this.call('PUT', `/environments/${this.cfg.environmentKey}/featurestates/${this.featureStateId}/`, {
        enabled: true,
        multivariate_feature_state_values: mv,
      });
      const after = await this.read();
      last = after.treatmentAllocation;
      if (last === pct) return { readBack: last, attempts: attempt };
      await new Promise((r) => setTimeout(r, 300 * attempt));
    }
    throw new Error(`allocation not confirmed after ${maxAttempts} attempts (read back ${last}%, wanted ${pct}%)`);
  }

  /** Flagsmith Feature Health: marks the feature (Un)healthy in the dashboard, with reasons + links. */
  async reportHealth(flag: string, environment: string, status: 'healthy' | 'unhealthy', texts: { title: string; text: string }[], urls: { title: string; url: string }[]): Promise<void> {
    if (!this.cfg.healthWebhookUrl) throw new Error('no Feature Health webhook configured');
    const res = await fetch(this.cfg.healthWebhookUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ feature: flag, environment, status, reason: { text_blocks: texts, url_blocks: urls } }),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`Feature Health webhook → ${res.status}`);
  }

  /** Latest health events for this project (used by the CI gate). */
  async healthEvents(): Promise<{ feature: number; environment: number | null; type: string; created_at: string; reason: any }[]> {
    return this.call('GET', `/projects/${this.cfg.projectId}/feature-health/events/`);
  }

  dashboardLink(): string | undefined {
    if (!this.cfg.dashboardUrl) return undefined;
    return `${this.cfg.dashboardUrl}/project/${this.cfg.projectId}/environment/${this.cfg.environmentKey}/features?feature=${this.featureId}`;
  }
}
