# Demo video script (≤ 3 min, 1080p, your own voice)

The rubric asks: *"Does the video clearly show the problem, what you built and how Flagsmith fits in?"*
So the video has exactly those three parts, then one proof screen. Say each part's name out loud; it helps the judge score.

## Before recording (10 min)

1. `docker compose --profile second-app up -d`, wait 1 min. Then `docker compose exec tripwire tripwire reset`.
2. Browser at 125% zoom, bookmarks hidden, Do Not Disturb on. Tabs, left to right:
   ClinicQ `localhost:3000` · Flagsmith `localhost:8000` (logged in, `one_tap_booking` open) · Tripwire `localhost:7070`.
3. A terminal with a large font (≥ 18 pt) in the repo folder.
4. In Tripwire click **Start guarded rollout**, then wait ~70 s until the numbers show **HEALTHY**. Start recording now.

Record the screen and voice in one take per part. Cut every second where nothing changes. Real run, no replays.

## Script

| Time | Part | Screen | Say (roughly, in your own words) |
|---|---|---|---|
| 0:00–0:20 | **Problem** | ClinicQ booking page, click a doctor | "A hospital ships a new one-tap booking flow to 10% of patients. It has a bug: 1 in 5 of those bookings fail. Because it's only 10% of traffic, the overall error rate only goes from 1% to 3%, so the usual alert never fires. Patients just can't book." |
| 0:20–0:35 | **Problem** | Flagsmith: `one_tap_booking`, treatment at 10% | "Feature flags limit the damage, but someone still has to notice and pull the flag. LaunchDarkly automates that on its enterprise plan. Open-source Flagsmith leaves it to your own automation." |
| 0:35–0:50 | **What I built** | Tripwire UI (HEALTHY), then `tripwire.yaml` for 5 s | "Tripwire is that automation, open source, next to your self-hosted Flagsmith. It compares the new variant against the old one, using the variant label Flagsmith gave each patient. One policy file: the ramp and the guardrails." |
| 0:50–1:35 | **What I built** | Tripwire UI. **Click "1 in 5 fail"**. Keep the timer visible. | "I inject the bug. Orange is one-tap patients, grey is everyone else." Wait for the breach: "First bad check… second… rolled back." On the receipt: "*N* seconds from fault to flag off, verified by reading Flagsmith back. The receipt says what broke, how many patients were exposed and how to undo it. Rolling back is automatic because it can't make things worse. Widening always waits for a human." |
| 1:35–2:05 | **How Flagsmith fits in** | Flagsmith tab, refresh: **Unhealthy** badge + reasons. Then terminal: `tripwire gate one_tap_booking` (red ✗) | "Flagsmith is the engine here. Its percentage split *is* the rollout, the rollback is a Flagsmith write, and Flagsmith's own Feature Health now shows the flag as Unhealthy, with Tripwire's reasons. Our CI gate reads that and refuses to deploy on top of it." |
| 2:05–2:30 | **What I built** (trust + reuse) | Terminal: `node packages/tripwire/src/cli.ts backtest --from -10m`, then `localhost:7071` (pharmacy Tripwire) for 3 s | "Before you trust it with a real flag, `tripwire backtest` replays your past metrics through the same decision code and writes nothing. It matched the live decision in 31 of 31 runs. And it isn't tied to this app: here a second Tripwire guards a Python pharmacy service with only a new policy file." |
| 2:30–2:55 | **Proof** | EVAL.md headline table | "31 live runs: 18 of 18 injected failures rolled back. One false rollback in 10 clean runs, explained in EVAL.md. A normal alert would have fired in none of the 21 fault runs. Thresholds come from an A/A run." |
| 2:55–3:00 | Close | GitHub repo page | "Tripwire: guarded rollouts for open-source Flagsmith. Link below." |

Say the real number you see on the receipt, not a number from this script.

## Upload

YouTube, **unlisted** or public. Title: *Tripwire: automatic guarded rollouts for self-hosted Flagsmith*.
Description: one-line pitch, repo link, and chapters:

```
0:00 The problem
0:35 What I built: Tripwire
1:35 How Flagsmith fits in
2:05 Backtest and a second app
2:30 Evaluation
```

Then put the link in README.md line 10 (replace ⟨YouTube link⟩).
