# Progress

## Done (Sat 28 Nov, block A–C)
- Self-hosted Flagsmith in compose. Admin API verified from OpenAPI + source (docs/flagsmith-api-notes.md).
- Feature Health works on OSS. Dashboard badges enabled via Flagsmith-on-Flagsmith.
- Tripwire core: pure evaluate(), event-sourced state, crash recovery, Flagsmith client with read-back verify, webhooks, CLI, gate.
- ClinicQ sample app + traffic-gen + Prometheus. One-command `docker compose up`.
- Live UI with receipt, ramp, guardrail streaks, audit trail, fault injection.
- scripts/prove.ts (9/9 PASS), scripts/aa.ts (A/A thresholds), scripts/bench.ts (scenario matrix → EVAL.md).
- Agent Skill (Track 04), GitHub Action, CI workflow, docs.

## Next
- Fill README numbers from EVAL.md. Screenshot docs/img/rollback.png.
- Push the public repo. File the upstream issue (docs/upstream-issue.md) and link it.
- Record the demo video (docs/demo-video.md). Record the token count of an Agent Skill run (Track 04).
- Optional: deploy ClinicQ publicly for real traffic; Track 01 experiment.

## Blocked
- Nothing.
