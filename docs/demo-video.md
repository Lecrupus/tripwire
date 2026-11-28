# Demo video script (~3 min, record at 1080p in your own voice)

Setup before recording: `docker compose up -d`, wait 1 min, then `tripwire reset`. Open three browser tabs:
Tripwire `localhost:7070`, Flagsmith `localhost:8000` (logged in), ClinicQ `localhost:3000`. Zoom the browser to 125%.
Click **Start guarded rollout**, then wait ~70 s for the warm-up so live numbers show. Hide bookmarks. Turn on Do Not Disturb.

| Time | Screen | Say (roughly) |
|---|---|---|
| 0:00–0:15 | ClinicQ booking page | "It's 2 AM. A hospital ships one-tap booking to 10% of patients. It has a bug: 1 in 5 bookings fail. How long until someone notices?" |
| 0:15–0:35 | Flagsmith dashboard, the `one_tap_booking` flag at 10% | "Feature flags make this a 10% problem, not 100%. But someone still has to notice and pull the flag. LaunchDarkly automates that only on Enterprise. Flagsmith's docs say: build your own automation. So I did, for self-hosted Flagsmith." |
| 0:35–0:55 | Terminal: `docker compose up`, then `tripwire.yaml` | "Tripwire: one compose file. Self-hosted Flagsmith, the app, Prometheus and Tripwire. This policy file is the whole contract: ramp, guardrails, what's automatic and what needs a human." |
| 0:55–1:50 | **Tripwire UI. Click "1 in 5 fail".** | "Fault injected. Watch the orange line: that's one-tap users only. The grey line is everyone else. The overall error rate is only about 3%, so a normal alert never fires." Pause while it breaches: "First bad check… second… rolled back." Point at the receipt: "**About 20 seconds** from fault to flag off (median 23 s over 6 runs), verified by reading Flagsmith back. Here's the evidence and the undo command." |
| 1:50–2:10 | Flagsmith tab, refresh | "Flagsmith itself now marks the feature **Unhealthy** through Feature Health, with Tripwire's reasons. And our CI gate refuses to deploy:" run `tripwire gate one_tap_booking` and show the red ✗. |
| 2:10–2:30 | Tripwire: Heal → Resume. Fast-forward to AWAITING APPROVAL → click Approve → 25% | "Rolling back is automatic because it can't hurt. Widening always waits for a human. Approve, and it goes to 25%." |
| 2:30–2:45 | Flagsmith: change the weight by hand → Tripwire shows PAUSED "changed by admin@…" | "If a human edits the flag mid-rollout, Flagsmith's webhook tells Tripwire. It pauses instead of fighting you." |
| 2:45–3:00 | EVAL.md table, then the repo | "31 live runs: 18 of 18 injected failures rolled back, and one false rollback in 10 clean runs, which we explain in EVAL.md. A normal alert would have caught none of them. A/A-derived thresholds, a crash-safe audit log, and an Agent Skill for the same workflow with the Flagsmith CLI. Tripwire: guarded rollouts for open-source Flagsmith." |

Tips: cut every second where nothing changes on screen. Keep the timer card (top right) visible during the fault.
Upload to YouTube (unlisted is fine) and add chapters in the description.
