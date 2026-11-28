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
| `src/cli.ts` | `tripwire status/approve/resume/…`, `tripwire gate` (CI, Flagsmith-only), `tripwire backtest`. | |
| `src/backtest.ts` | Replays a policy over Prometheus history: range queries → the **same `evaluate()`** → timeline of would-be actions. Writes nothing. | re-arms after each would-be action as if a human resumed |
| `examples/pharmacy/app.py` | Second app (Python, `flagsmith` SDK, flag `fast_refill`). Proves the "one metric label" contract. | `variant_for`, metric labels |
| `apps/clinicq/server.ts` | The sample app. Evaluates the flag per patient and labels **every metric with `variant`**. | `defaultFlagHandler` → control if Flagsmith is down |
| `scripts/bootstrap.ts` | Idempotent setup of a fresh Flagsmith. | |

## Questions

**What's new? Isn't this just LaunchDarkly's guarded rollouts?** The idea exists, but only as a paid feature of a closed platform.
Tripwire is the first open-source version for self-hosted Flagsmith, and it adds three things we haven't seen elsewhere: (1) `tripwire backtest`,
which runs the *same* decision function over your past metrics so you can trust it before giving it control (validated: same decision
as live in 31/31 runs); (2) a rollback receipt, plus Flagsmith's own Feature Health turning Unhealthy, plus a CI gate that reads it, which closes the
loop from runtime back to deploys; (3) the whole contract is one metric label, shown on a second app in another language.

**How would a team adopt it safely?** Step 1: label metrics with the variant. Step 2: `tripwire backtest --from -7d` on real history to see
how often it would fire and whether it would have caught past incidents; tune thresholds (`scripts/aa.ts`). Step 3: give it one flag.
Rollback is the only automatic action, and it can't make things worse than the old flow.

**Does it work beyond the demo app?** Yes: `examples/pharmacy` is Python, uses the Python SDK, different metric names, and runs under a
second Tripwire container from the same image with only a new policy file. `node scripts/prove-reuse.ts` → ALL PASS (rollback 30.5 s
after the fault; slower than ClinicQ's ~20 s because it has less traffic per window).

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

**What stops false rollbacks?** Five things, all tested in `test/evaluate.test.ts`:
1. Minimum samples per variant: no decision on tiny data.
2. `breach_for` consecutive checks, and one healthy check resets the count.
3. The delta threshold sits above the measured A/A noise (`docs/thresholds.md`).
4. Warm-up: after any allocation change, no decision until the window holds only post-change data. We found this one live:
   resume immediately rolled back again on the old window. Then we fixed it and added a test.
5. Confirm window: a breach must also show in the last 20 s, i.e. it is still happening. This came from our own benchmark:
   a 5 s burst stays in a 60 s window for a minute, so "2 consecutive checks" counted one finished burst twice, and 2 of 4
   blip runs rolled back. Consecutive checks over an overlapping window are not independent.

Evidence: false actions on healthy and blip runs in `EVAL.md`: **1/10** (6/6 healthy clean, 3/4 blip clean). The confirm window
cut blip rollbacks from 2/4 to 1/4 but did not remove them. In the remaining run treatment was already 2.4 pp above control
before the burst, and a 20 s confirm window still overlaps a 5 s burst for two checks 5 s apart. Rule of thumb:
(`breach_for` − 1) × `check_interval` must be ≥ `confirm_window` + burst length to never double-count. The demo policy chooses
speed. If asked: "we found it, measured it, and wrote down the trade-off instead of tuning on the same four runs".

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
- One flag per Tripwire instance (run one per flag, as the pharmacy example does). Flagsmith's environment webhook points at one
  receiver, so the second instance detects human edits by polling (every check) instead of by webhook.
- Backtest assumes a rollout at the current allocation started at `--from`; it can't know about allocation changes in the past.
- Segment-specific rollback is not implemented.
- Environment-level allocation only. Environments with v2 feature versioning need the versions API instead.
- Thresholds were calibrated on one machine with synthetic traffic. Rerun `scripts/aa.ts` on your own traffic.
