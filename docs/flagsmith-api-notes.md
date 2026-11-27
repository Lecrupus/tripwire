# Flagsmith on self-hosted: what we verified, and what bit us

Everything below was checked against a running self-hosted Flagsmith (the official `docker.flagsmith.com/flagsmith/flagsmith:latest`
image, dashboard v2.295.2) by reading its OpenAPI spec (`/api/v1/swagger.json`), its source inside the container, and live calls.
Nothing here is from memory.

## Routes Tripwire uses

| Purpose | Call | Auth |
|---|---|---|
| Find flag + multivariate options | `GET /api/v1/projects/{p}/features/?search={name}` | `Api-Key <master key>` |
| Environment-level feature state | `GET /api/v1/environments/{envKey}/featurestates/?feature={id}` | same |
| **Change MV % allocation** | `PUT /api/v1/environments/{envKey}/featurestates/{id}/` with `{enabled, multivariate_feature_state_values:[{id, multivariate_feature_option, percentage_allocation}]}` | same |
| Read-back verify | `GET /api/v1/environments/{envKey}/featurestates/{id}/` | same |
| Feature Health provider | `POST /api/v1/projects/{p}/feature-health/providers/` `{"name":"Webhook"}` → returns a signed `webhook_url` | same |
| Report (un)healthy | `POST {webhook_url}` `{feature, environment, status: "healthy"\|"unhealthy", reason:{text_blocks:[{title,text}], url_blocks:[{title,url}]}}` | none (URL is signed) |
| Health state (CI gate) | `GET /api/v1/projects/{p}/feature-health/events/` (latest per feature) | `Api-Key` |
| Human edits → Tripwire | environment webhook `POST /api/v1/environments/{envKey}/webhooks/` `{url, enabled, secret}`; payload `data.new_state.multivariate_feature_state_values[].{multivariate_feature_option:{id,value}, percentage_allocation}`, `data.changed_by`; header `X-Flagsmith-Signature` = HMAC-SHA256(secret, body) | — |
| Per-user variant | SDK `getIdentityFlags(patientId)` → `getFeatureValue('one_tap_booking')` | environment key |

## Gotchas (each cost us time, and each is handled in the repo)

1. **`PATCH` on a feature state silently ignores the allocation.**
   `PATCH /environments/{key}/featurestates/{id}/` with `multivariate_feature_state_values` returns **200** and
   `{"feature":1,"enabled":true}`, but the allocation is unchanged. The view routes `partial_update` to
   `FeatureStateSerializerCreate`, which only has `feature` and `enabled`. `PUT` uses the full serializer and works.
   → Tripwire always uses `PUT` **and verifies every write by reading it back** (`flagsmith.ts:setTreatmentAllocation`).
   Upstream report draft: [upstream-issue.md](upstream-issue.md).

2. **Feature Health UI is hidden on self-hosted by default.** The API works (events, the "Unhealthy" system tag),
   but the dashboard only shows badges when its own "Flagsmith on Flagsmith" flag `feature_health` is on. Self-hosted
   installs don't have one. Fix: point `FLAGSMITH_ON_FLAGSMITH_API_URL/_KEY` at **the same instance**. The bootstrap creates
   an environment with a fixed key (environment `api_key` is writable on create) and a `feature_health` flag that is on.

3. **Webhooks to private addresses are blocked** (SSRF protection): `"URLs must not target internal or private network addresses."`
   It passes only if the hostname doesn't resolve yet, which makes it flaky in compose. Fix: `SSRF_ALLOWED_HOSTS=tripwire.internal`.
   The URL validator also needs a dotted hostname, so the Tripwire container has the network alias `tripwire.internal`.

4. **Self-hosted free plan = one project.** Creating a second project returns 403, so the dashboard's UI-flag environment
   lives inside the ClinicQ project.

5. **Flagsmith CLI credentials are host-scoped.** Against a self-hosted URL, `FLAGSMITH_API_KEY` is ignored. Set
   `FLAGSMITH_API_KEY_localhost_8000` (the host with `.`/`:` replaced by `_`). The CLI's `flag update --weight variant=N` changes
   MV weights, which the Agent Skill uses.

6. **Remote evaluation creates identities.** Every patient id evaluated via `getIdentityFlags` becomes a Flagsmith identity.
   That's useful (you can see who was exposed) but noisy at load. Local evaluation (server-side key) would avoid it, at the cost
   of rollback taking effect only after the SDK's next environment poll.
