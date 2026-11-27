# Architecture & judge Q&A

Read this before the demo. Every question below has come up for projects like this one.

## The code in 2 minutes

| File | What it does | Lines worth knowing |
|---|---|---|
| `packages/tripwire/src/evaluate.ts` | **The brain.** A pure function `(policy, observation, state, now) → decision`. No I/O. | warm-up → min samples → per-guardrail breach + streak → rollback > pause > step-passed |
| `src/state.ts` | Event-sourced state. Every event is appended to a JSONL file; state = `reduce(events)`. | `pendingAllocation` = decided but not yet verified, re-applied after a crash |
| `src/controller.ts` | The loop: observe (Prometheus) → drift check (Flagsmith) → `evaluate` → act → log. Human actions (start/approve/resume/rollback). | `serial()` queue: no two actions interleave |
| `src/flagsmith.ts` | Admin API client. `setTreatmentAllocation` = read → PUT → read back, retry ×3. Feature Health webhook. | read-back exists because PATCH silently no-ops |
| `src/prom.ts` | Renders `$VARIANT`/`$WINDOW` into PromQL, queries both variants. | `NaN` (0/0) → `null` = "no data", never "0% errors" |
| `src/server.ts` | HTTP API, UI, `/hooks/flagsmith` (HMAC-verified), receipts. | |
| `src/cli.ts` | `tripwire status/approve/resume/…` and `tripwire gate` (CI, Flagsmith-only). | |
| `apps/clinicq/server.ts` | The sample app. Evaluates the flag per patient and labels **every metric with `variant`**. | `defaultFlagHandler` → control if Flagsmith is down |
| `scripts/bootstrap.ts` | Idempotent setup of a fresh Flagsmith. | |

## Questions

**Why not just use Flagsmith's own features?** Flagsmith gives you the parts: multivariate allocation, Feature Health,
webhooks, identities. Its blog describes automatic rollback as "your own automation calls the API". Release Pipelines
(beta) stage rollouts but revert by hand. LaunchDarkly sells this as guarded rollouts (Enterprise + add-on). Tripwire is
that automation, open source and self-hosted.

**How is Flagsmith "core" here?** It decides who is in which variant (identities + MV allocation). Tripwire's action
*is* a Flagsmith write. The result shows in Flagsmith's own UI (Feature Health → Unhealthy). Human edits arrive as Flagsmith
webhooks. CI asks Flagsmith (`tripwire gate`). Remove Flagsmith and nothing is left.

**Why is rollback automatic but widening manual?** Asymmetric risk. Rolling back to 0% sends users to the old flow,
which was serving 90% of them anyway. It can't make things worse. Widening exposes more people, so a human decides.
Latency regressions are "pause and ask": slower isn't clearly broken.

**What stops false rollbacks?** Four things, all tested in `test/evaluate.test.ts`:
1. Minimum samples per variant: no decision on tiny data.
2. `breach_for` consecutive checks, and one healthy check resets the count.
3. The delta threshold sits above the measured A/A noise (`docs/thresholds.md`).
4. Warm-up: after any allocation change, no decision until the window holds only post-change data. We found this one live:
   resume immediately rolled back again on the old window. Then we fixed it and added a test.

Evidence: false actions on healthy and blip runs in `EVAL.md`.

**What if control is also failing (shared outage)?** The delta stays small, so Tripwire doesn't blame the new flow. The
absolute ceiling still fires, because above 5% failures patients are hurt either way (tested).

**What if Tripwire crashes mid-rollback?** The intent (`ROLLBACK`, `pendingAllocation: 0`) is logged before the API call.
On restart the log is replayed and the pending allocation is re-applied. Setting 0% twice is a no-op. A torn last line is
skipped. Tested (unit) and exercised (`crash` scenario in the benchmark).

**What if a human changes the flag in the Flagsmith dashboard mid-rollout?** Flagsmith's environment webhook tells Tripwire
(HMAC-verified, with `changed_by`). A polling drift check is the fallback. Tripwire **pauses** and says who changed it. It
never fights a human.

**Why Prometheus?** It's what self-hosters already run. The policy is just PromQL with `$VARIANT`, so any app that labels
metrics with the variant works. OTel → Prometheus works too.

**Is the data real?** The traffic in the benchmark is synthetic (`traffic-gen`, labelled `source="synthetic"`) and faults are
injected. Real visitors to ClinicQ are labelled `source="real"`. We say this in README and EVAL.md rather than hide it.

**What did AI do?** AI assistance (Claude Code) was used for code and docs. Every design decision is written down here, and
the decision logic is a small pure function with tests you can read top to bottom.

## Limitations (say them before the judge does)
- One flag per Tripwire instance (run one per flag, or extend `tripwire.yaml` to a list).
- Segment-specific rollback is not implemented.
- Environment-level allocation only. Environments with v2 feature versioning need the versions API instead.
- Thresholds were calibrated on one machine with synthetic traffic. Rerun `scripts/aa.ts` on your own traffic.
