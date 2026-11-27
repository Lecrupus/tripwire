---
name: flagsmith-guarded-rollout
description: Roll out a Flagsmith multivariate flag in safe steps (e.g. 10% → 25% → 50% → 100%) using only the Flagsmith CLI, checking Feature Health before every step, rolling back to 0% on harm, and asking the human before every production change. Use when asked to ship, ramp, widen, canary or roll back a flagged feature.
license: MIT
metadata:
  author: lecrupus
  version: "1.0"
---

# Guarded rollout with the Flagsmith CLI

Goal: move a multivariate flag's treatment weight up a ramp, **never** widen without the human's "yes",
and pull it to 0% the moment Flagsmith Feature Health says it is unhealthy. Keep output short: one line per step.

## Inputs (ask once if missing)
`FEATURE` (multivariate flag), `VARIANT` (treatment value, default `treatment`), `ENV` (environment key),
`PROJECT` (name or id), `RAMP` (default `10 25 50 100`).

## 0. Preflight (read-only)
```sh
flagsmith auth status --no-input
flagsmith flag get $FEATURE -p $PROJECT -e $ENV --no-input --jq '{enabled, variants}'
```
Stop and explain if: not authenticated, the flag is not `multivariate`, or `$VARIANT` is not among `variants`.
Self-hosted: credentials are host-scoped, so set `FLAGSMITH_API_URL=https://flags.example.com` and
`FLAGSMITH_API_KEY_flags_example_com=<key>` (dots and colons become `_`).

## 1. Health check (run before every step and after every wait)
```sh
flagsmith api api/v1/projects/$PROJECT_ID/feature-health/events/ --no-input \
  --jq "[.[] | select(.feature == $FEATURE_ID and .type == \"UNHEALTHY\")] | length"
```
`0` means healthy. Anything else means **go to step 4 now**. You do not need the human's OK to reduce exposure.
Get `PROJECT_ID`/`FEATURE_ID` once from `flagsmith feature get $FEATURE -p $PROJECT --json --jq '{id, project}'`.

## 2. Plan, then confirm (production safety)
Print the plan in one line, e.g. `one_tap_booking: 0% → 10% → 25% → 50% → 100%, health-checked between steps`.
Then **ask the human to confirm the first step.** Never chain steps without a fresh confirmation for each one.

## 3. Take one step
```sh
flagsmith flag update $FEATURE -p $PROJECT -e $ENV --weight $VARIANT=$PCT --no-input
flagsmith flag get $FEATURE -p $PROJECT -e $ENV --no-input --jq ".variants[] | select(.value == \"$VARIANT\") | .weight"
```
The read-back **must** print `$PCT`. If it doesn't, retry once, then stop and report. Never assume a write succeeded.
Report `✓ $FEATURE at $PCT% (verified)`. Wait the agreed soak time (ask; default 30 min in production),
run the health check, then ask: `Healthy at $PCT%. Widen to <next>%? (yes/no)`.

## 4. Roll back (allowed without asking, because it only reduces exposure)
```sh
flagsmith flag update $FEATURE -p $PROJECT -e $ENV --weight $VARIANT=0 --no-input
flagsmith flag get $FEATURE -p $PROJECT -e $ENV --no-input --jq ".variants[] | select(.value == \"$VARIANT\") | .weight"
```
Verify `0`, then print a 3-line receipt: what was unhealthy (copy `reason.text_blocks` from the event),
`weight N% → 0% (verified)`, and how to resume. Resuming is a new step 2 and needs the human's confirmation.

## Rules
- Writes need a human "yes", except rollback to 0%.
- Every write is followed by a read-back. Report verified values only.
- One step at a time. Never jump to 100% from below the last ramp step.
- If a human changed the weight outside this workflow (read-back differs from what you set last), stop and ask.
- Prefer `--jq` filters over full JSON to keep output small.

## Automating it
For continuous watching with metric guardrails (error rate and latency per variant, anti-flap, crash-safe audit log),
run **Tripwire** (this repo). It does steps 1–4 every 5–15 s and marks the flag Unhealthy in Flagsmith itself.
