# Tripwire: guarded rollouts for self-hosted Flagsmith

**Tripwire watches every feature you roll out with Flagsmith. If the new variant starts hurting users, it pulls the flag in seconds,
marks the feature Unhealthy in Flagsmith, and writes an evidence receipt. Widening the rollout always waits for a human.**

Open source (MIT) · runs next to your self-hosted Flagsmith · one `docker compose up` · Toggle Wars Track 03 (Build on Open Source Flagsmith)

![Tripwire rolling back a bad release](docs/img/rollback.png)

**Demo video:** ⟨YouTube link⟩ · **Proof:** `node scripts/prove.ts` → 9/9 PASS · **Evaluation:** [EVAL.md](EVAL.md) (31 live runs)

---

## The problem

A small hospital ships *one-tap booking* to 10% of patients behind a Flagsmith flag. A bug makes 1 in 5 of those bookings fail.
Because only 10% of traffic sees it, the overall error rate barely moves (≈3%), so the usual "error rate > 5%" alert never fires.
The night-shift receptionist finds out the next morning.

**The gap.** Feature flags make the blast radius small, but someone still has to notice and pull the flag.
- LaunchDarkly automates this as [guarded rollouts](https://launchdarkly.com/docs/home/releases/managing-guarded-rollouts), on enterprise plans.
- Flagsmith's own guidance on [automatic rollback](https://www.flagsmith.com/blog/automatic-rollback) is that your monitoring marks a feature unhealthy and *your own automation* calls the API.
- There was no open-source version of that automation for self-hosted Flagsmith. **Tripwire is that automation.**

## What it does

```
patients ─▶ ClinicQ ── getIdentityFlags(patient) ──▶ Flagsmith (self-hosted)
              │ metrics labelled variant="control|treatment"        ▲   ▲
              ▼                                                     │   │ Feature Health: Unhealthy + reasons
          Prometheus ◀── PromQL per variant, every 5 s ── Tripwire ─┘   │ PUT allocation → read back → verify
                                                            │  ▲        │
                         receipts · audit log · UI · CLI ◀──┘  └─ environment webhook (a human changed the flag → pause)
```

| Situation | Tripwire's response | Why |
|---|---|---|
| Treatment error rate breaches (ceiling or Δ vs control) for 2 checks in a row | **Automatic rollback** to 0%, verified by read-back. Feature marked **Unhealthy** in Flagsmith. Receipt. | Harm is unambiguous, and 0% can't make it worse |
| Latency regression | **Pause and ask** a human | Slower isn't clearly broken |
| Step healthy for `step_min_duration` | **Ask for approval** to widen (UI button or `tripwire approve`) | Widening exposes more people, so a human decides |
| Someone edits the flag in the Flagsmith dashboard | **Pause** and say who did it (Flagsmith webhook, HMAC-verified) | Never fight a human |
| Tripwire crashes mid-action | Replay the JSONL log and finish the pending change | Crash-safe and idempotent |
| CI deploy while the flag is Unhealthy | `tripwire gate` / GitHub Action **fails the job** | Don't ship on top of a known-bad release |

## How Flagsmith is used

Flagsmith is the engine, not a sticker: every decision reads or writes it.

| Flagsmith capability | How Tripwire uses it | Where |
|---|---|---|
| **Multivariate flags + % allocation** | The ramp (10 → 25 → 50 → 100%) *is* the treatment allocation. Rollback = allocation → 0%. | `packages/tripwire/src/flagsmith.ts` `setTreatmentAllocation` |
| **Admin API (self-hosted)** | `PUT` featurestate, then a read-back verify on every write (PATCH silently ignores allocations, see below) | `flagsmith.ts` `read`, `setTreatmentAllocation` |
| **Feature Health (Webhook provider)** | Marks the feature Unhealthy/Healthy with Tripwire's reasons and a receipt link. Visible in the dashboard. | `flagsmith.ts` `reportHealth`, `controller.ts` `finishRollback` |
| **Identities + SDK evaluation** | ClinicQ evaluates the flag per patient. The variant becomes a metric label, which is what makes per-variant guardrails possible. | `apps/clinicq/server.ts` `variantFor` |
| **Environment webhooks** | A human change in the dashboard pauses the rollout, attributed to `changed_by` | `server.ts` `/hooks/flagsmith` |
| **Feature Health events API** | CI gate: fail the build if the flag is Unhealthy | `src/cli.ts` `gate`, `action.yml` |
| **Flagsmith on Flagsmith** | The self-hosted dashboard reads its own UI flag (`feature_health`) from the same instance, which turns on the Feature Health UI | `docker-compose.yml`, `scripts/bootstrap.ts` |
| **Flagsmith CLI** | The [Agent Skill](skills/flagsmith-guarded-rollout/SKILL.md) runs the same workflow with `flagsmith flag update --weight` | `skills/` |
| **Master API keys, providers, environments** | Created idempotently on first boot | `scripts/bootstrap.ts` |

## Quickstart

```bash
git clone https://github.com/lecrupus/tripwire && cd tripwire
cp .env.example .env          # optional: set NOTIFY_WEBHOOK_URL for Discord receipts
docker compose up -d          # Flagsmith + ClinicQ + Prometheus + traffic + Tripwire (~1 min first boot)
```

1. Open **Tripwire** at http://localhost:7070 → **Start guarded rollout** (the flag goes to 10% in Flagsmith).
2. After ~70 s of warm-up, click **1 in 5 fail**. Tripwire rolls back in ~20 s and shows the receipt.
3. Open **Flagsmith** at http://localhost:8000 (`admin@clinicq.local` / `change-me-Tripwire-2026`, from `.env.example`): `one_tap_booking` shows **Unhealthy**.

ClinicQ (the sample app) runs at http://localhost:3000 and Prometheus at http://localhost:9090.
CLI: `docker compose exec tripwire tripwire status` (or `node packages/tripwire/src/cli.ts status` with Node ≥ 23.6).

### Use it with your own app
1. Label your request metrics with the variant the user got from Flagsmith (`variant="control"|"treatment"`). That's the only contract.
2. Write a `tripwire.yaml` for your flag: ramp, PromQL guardrails with `$VARIANT`/`$WINDOW`, and thresholds (calibrate them with `scripts/aa.ts`).
3. Run the `tripwire` container with `FLAGSMITH_API_URL`, `FLAGSMITH_API_KEY` (master key), `FLAGSMITH_ENVIRONMENT_KEY`, `FLAGSMITH_PROJECT_ID`, `PROMETHEUS_URL` and the Feature Health webhook URL.

## `tripwire.yaml`

```yaml
flag: one_tap_booking
environment: production
ramp: [10, 25, 50]              # approving the last step promotes to 100%
check_interval: 5s
step_min_duration: 120s         # demo; 30m+ in production
window: 60s
confirm_window: 20s             # breach must still be happening now (see EVAL.md: blip)
sample_query: sum(increase(http_requests_total{route="/book",variant="$VARIANT"}[$WINDOW]))
min_samples_per_variant: 100
guardrails:
  - name: booking_error_rate
    query: (sum(rate(http_requests_total{route="/book",status=~"5..",variant="$VARIANT"}[$WINDOW])) or vector(0)) / sum(rate(http_requests_total{route="/book",variant="$VARIANT"}[$WINDOW]))
    max_absolute: 0.05          # policy: 1 in 20 failing is never OK
    max_delta_vs_control: 0.03  # from A/A noise, see docs/thresholds.md
    breach_for: 2
    on_breach: rollback
  - name: p95_latency_seconds
    query: histogram_quantile(0.95, sum by (le) (rate(booking_latency_seconds_bucket{variant="$VARIANT"}[$WINDOW])))
    max_delta_vs_control: 0.3
    breach_for: 3
    on_breach: pause_and_ask
```

## Proof

- **End-to-end:** `node scripts/prove.ts` runs against the live stack and asserts: rollout at 10% → fault → rollback → Flagsmith reads 0% →
  Feature Health Unhealthy → CI gate fails → human resume → gate passes. **9/9 PASS.**
- **Evaluation:** [EVAL.md](EVAL.md): 31 live runs over 7 scenarios (healthy, 20% and 5% failures, slow burn, one-off blip, latency, crash).
  Detection **18/18**, false actions on healthy/blip runs **1/10** (one blip run rolled back; cause and trade-off in EVAL.md), latency regressions paused 3/3, median fault → flag verified off **23.1 s** (20% failures). A conventional aggregate alert (> 5% for 2 min) fired in **0 of 21** fault runs.
- **Thresholds are measured, not guessed:** [docs/thresholds.md](docs/thresholds.md) (A/A run, mean + 3σ).
- **Unit tests:** 18 tests on the pure decision function and the event-sourced state (`cd packages/tripwire && npm test`).
- **Audit trail:** every decision and action is appended to a JSONL log, served at `/api/events`. Sample: [examples/events.sample.jsonl](examples/events.sample.jsonl).

## Built for Track 03

| Judges look for | Tripwire |
|---|---|
| Self-hosted Flagsmith | Ships the official self-hosted Flagsmith in its compose file and bootstraps it in one command. Found and worked around 3 self-hosted gotchas ([notes](docs/flagsmith-api-notes.md)). |
| Integrations & plugins | Prometheus/PromQL → Flagsmith Feature Health. Flagsmith webhooks → Tripwire. Discord webhook receipts (optional, `NOTIFY_WEBHOOK_URL`). GitHub Action. |
| Developer tools | Live UI, `tripwire` CLI, CI gate, Agent Skill for the Flagsmith CLI |
| Easy for others to reuse | A policy file plus one metric label. Works for any app and any multivariate flag. |

Also entered: **Track 04** with [`skills/flagsmith-guarded-rollout`](skills/flagsmith-guarded-rollout/SKILL.md) (Flagsmith CLI only, confirms every production change).

## What bit us (and an upstream report)

- `PATCH` on a feature state returns 200 but **silently ignores the allocation change**. Tripwire uses `PUT` and verifies every write. Issue draft: [docs/upstream-issue.md](docs/upstream-issue.md) ⟨link once filed⟩.
- Feature Health badges are hidden on self-hosted until the dashboard's own `feature_health` flag is on. Solved by pointing Flagsmith-on-Flagsmith at the same instance.
- Webhooks to private addresses are blocked (SSRF). Solved with `SSRF_ALLOWED_HOSTS`.
- Right after a rollback, resuming re-triggered a rollback from stale window data. Fixed with a warm-up rule (unit-tested).

Details: [docs/flagsmith-api-notes.md](docs/flagsmith-api-notes.md) · design decisions: [docs/judge-qa.md](docs/judge-qa.md)

## Limitations

- One flag per Tripwire instance. Environment-level allocation only (no segment-specific rollback yet). Environments with v2 feature versioning need the versions API.
- Benchmark traffic is synthetic (`traffic-gen`, labelled `source="synthetic"`) and the faults are injected. Real ClinicQ visitors are labelled `source="real"`.
- Thresholds were calibrated on one machine. Rerun `scripts/aa.ts` on your own traffic.

## AI disclosure

Built with AI assistance (Claude Code) for code and documentation. The decision logic is a small, pure, unit-tested function
(`evaluate.ts`), and every design choice is explained in [docs/judge-qa.md](docs/judge-qa.md).

## License

MIT
