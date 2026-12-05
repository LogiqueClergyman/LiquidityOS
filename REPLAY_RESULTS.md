# LiquidityOS — walk-forward REPLAY results

> **REPLAY.** Every number below is simulated by running the same agent loop that runs live on historical **mainnet** data (SaucerSwap V2 pool 9, V1 pool 160), deciding only on information available at each step, with the same fee accrual (per real swap) and cost rules as the paper book. It is a paper result for a $2,000 book in USD — **not profit**, and not a prediction of future results.

Generated 2026-12-05T00:55:29Z by `npx tsx scripts/replay.ts` (tune → test → baselines → report).

## Windows

| Window | Replay days | From (UTC) | To (UTC) | What runs |
|---|---|---|---|---|
| Warm-up | 1–7 | 2026-09-05T00:00:00Z | 2026-09-12T00:00:00Z | nothing is decided: the engine needs 7 days of 5-minute returns |
| TUNE | 8–60 | 2026-09-12T00:00:00Z | 2026-11-04T00:00:00Z | engine-only grid search (24 combos), fee-calibration scalar |
| TEST | 61–90.9 | 2026-11-04T00:00:00Z | 2026-12-04T21:00:00Z | frozen parameters, out of sample: engine-only run (done) and full agent with the LLM (pending API key) |

History cache: 26,182 pool-9 and 26,182 pool-160 5-minute candles, 478,318 pool-9 Swap events (2026-09-05 → 2026-12-04). Hourly decision cycles, 5-minute out-of-range checks (early cycle when the book leaves its range), 24 h grading horizon. Every strategy starts with the same $2,000 at the window's first price; "hold" = the start position's token amounts held.

## Frozen parameters and how they were chosen

- **Grid (TUNE only, engine only):** λ ∈ {0, 0.1, 0.25, 0.5} × switch-buffer floor ∈ {$0.5, $2, $5} × candidate widths ∈ {±2/5/10/20%, ±5/10/20/30%} = 24 full replays of the 53-day TUNE window, 2000 Monte Carlo paths each (same as TEST, not reduced), 8 parallel processes, 40.3 min wall time (above the ≈20 min target: the 8-core machine was shared with other heavy processes, load average ≈ 26). Everything else at the engine defaults (24 h horizon, deploy 50%/100%, buffer = max(floor, 3 × MC noise), no reserve floor).
- **Objective:** mean(daily excess vs hold) − 0.5 · max(0, −CVaR5(daily excess)), USD/day; daily excess = Δ(NAV − hold) per UTC day. It is the engine's own risk-adjusted score at daily resolution; it does not look at grades.
- Tune runs use the stub decision step (it executes exactly the engine's SWITCH recommendations) with the hourly heartbeat off: with the stub a heartbeat never changes a decision, it only stores prompts. The TEST runs use the live trigger set (switch, out of range, anomaly, hourly heartbeat).

Top 5 of the grid (TUNE, REPLAY):

| Rank | Combo | Objective $/day | Mean daily excess | Daily CVaR5 | vs hold | vs unmanaged | Fees | Costs | Switches | Time in range |
|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | #21 λ=0.5 buf=$0.5 W=5/10/20/30% | -0.024 | −$0.002 | −$0.04 | −$0.13 | −$46.60 | $0.00 | $0.13 | 1 | 0% |
| 2 | #22 λ=0.5 buf=$2 W=5/10/20/30% | -0.024 | −$0.002 | −$0.04 | −$0.13 | −$46.60 | $0.00 | $0.13 | 1 | 0% |
| 3 | #23 λ=0.5 buf=$5 W=5/10/20/30% | -0.024 | −$0.002 | −$0.04 | −$0.13 | −$46.60 | $0.00 | $0.13 | 1 | 0% |
| 4 | #17 λ=0.1 buf=$5 W=5/10/20/30% | -7.506 | +$0.156 | −$15.32 | +$8.28 | −$38.20 | $30.86 | $4.70 | 16 | 5% |
| 5 | #16 λ=0.1 buf=$2 W=5/10/20/30% | -10.318 | +$0.063 | −$20.76 | +$3.36 | −$43.11 | $68.21 | $9.91 | 26 | 15% |
| … | worst: #12 λ=0 buf=$0.5 W=5/10/20/30% | -68.345 | −$1.121 | −$134.45 | −$59.43 | −$105.90 | $124.15 | $22.64 | 52 | 20% |

- **Frozen:** λ = 0.5, buffer floor = $0.5, widths = ±5%, ±10%, ±20%, ±30%, paths = 2000, fee calibration = 0.794 (`config/frozen-params.json`, frozen 2026-12-05T00:43:33.781Z, from run `tune-main-c21`).
- **What the frozen configuration does:** #21, #22, #23 behave identically on TUNE — they exit the start ±5% position to idle tokens in the first cycle (cost $0.13) and never deploy again (with λ = 0.5 and ±5–30% widths no candidate beat HOLD by the buffer), so the objective is ≈ 0; the tie is broken by the lowest index. Every configuration that deploys scored below it: their best mean daily excess (+$4.51/day) is outweighed by their worst days (daily CVaR5 between −$15.32 and −$134.45). With this objective, TUNE says "do not provide liquidity"; this matches the PRD's expected regime (fees covered only ~0.64 of LVR) but it means the frozen agent is a do-nothing policy, not a range manager.
- **Inventory drift on TUNE:** several deploying configurations ended far from hold with only a few switches (e.g. #20: −$92.93 with 3 switches, 1% in range; #9: −$94.88 with 3 switches, 0% in range; #10: −$94.88 with 3 switches, 0% in range): after a short range episode the engine exits to idle tokens with whatever HBAR/USDC mix the range left, and then carries that directional exposure for weeks. The engine scores against holding its *current* tokens, so it never sees this drift; the window-level benchmark (initial tokens) does.
- **Fee calibration (TUNE):** the engine's fee model for an always-in-range ±5% $2,000 position (realized 5-minute candle volume × 0.15% × 0.75 LP share × ℓ/(L_active+ℓ) with the liquidity profile known at each hour's start) predicted $809.41 over 1272 hours; the per-swap fees the ledger credits to the same ℓ were $642.82 → ratio **0.794** (weekly 1.01, 0.76, 0.82, 0.73, 0.73, 0.83, 0.71, 0.99). Volumes agree (swap input / candle volume = 0.9980), so the gap is in the liquidity-share term (median-per-bucket profile vs the active liquidity at each swap). Decision: realized/modeled = 0.794 with a stable weekly bias (7 full weeks 0.706–1.012, t = -4.9): applied as feeCalibration = 0.794.
- *Disclosure:* the first draft of the decision rule required every TUNE week to be on the same side of 1; one week at 1.012 failed it although the pooled bias was −21%, so the rule was changed to a t-test on weekly log-ratios (|t| ≥ 2) before the grid ran. During development the same scan was also printed once for the TEST window (ratio ≈ 0.82); it was not used for the decision, which rests on TUNE alone.
- Cross-check from the decision grades of all 24 TUNE runs (calibration applied): the chosen candidate's forecast fees vs the fees it realized over the next 24 h, pooled over 5,893 decisions with a fee forecast: realized/forecast = **0.371** ($30187 vs $81264; overlapping horizons). This mixes the fee-rate calibration with the path forecast (time in range, volume) — the scalar only fixes the former.

## TEST results (out of sample)

Window 2026-11-04T00:00:00Z → 2026-12-04T21:00:00Z (30.88 days), run `test-engine-only`: 741 cycles (0 early), 1 executed switch(es), 741 decision-step calls (stub), 718 decisions graded, 125 s.

| Strategy | vs hold | vs unmanaged | Fees | Costs | IL (approx.) | Switches | Turnover | Time in range | Max DD NAV | Max DD vs hold | Daily excess mean / CVaR5 | Positive days |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **Agent, engine only** (stub decision step) | −$0.12 (−1 bp) | +$279.11 (+1396 bp) | $0.00 | $0.12 | +$0.00 | 1 | $2000 | 0% | $371.44 (18.1%) | $0.12 | −$0.00 / −$0.06 | 0% |
| Hold initial tokens | +$0.00 (+0 bp) | +$279.23 (+1396 bp) | $0.00 | $0.00 | +$0.00 | 0 | $0 | 0% | $371.44 (18.1%) | $0.00 | +$0.00 / +$0.00 | 0% |
| Unmanaged ±5% (D1 start) | −$279.23 (−1396 bp) | +$0.00 (+0 bp) | $34.05 | $0.00 | −$313.28 | 0 | $0 | 23% | $643.85 (31.7%) | $315.50 | −$9.01 / −$63.50 | 32% |
| Static V2 ±5% (minted at start) | −$279.40 (−1397 bp) | −$0.17 (−1 bp) | $34.05 | $0.24 | −$313.21 | 1 | $2000 | 23% | $643.78 (31.7%) | $315.42 | −$9.01 / −$63.49 | 32% |
| Static V2 ±10% (minted at start) | −$263.99 (−1320 bp) | +$15.24 (+76 bp) | $29.13 | $0.31 | −$292.81 | 1 | $2000 | 31% | $634.91 (31.1%) | $290.25 | −$8.52 / −$65.13 | 39% |
| Static V1 full range | −$32.47 (−162 bp) | +$246.77 (+1234 bp) | $7.13 | $0.17 | −$39.42 | 1 | $2000 | 100% | $406.62 (19.8%) | $35.17 | −$1.05 / −$8.47 | 35% |
| Naive re-centre ±5% when out of range | −$316.86 (−1584 bp) | −$37.63 (−188 bp) | $183.22 | $35.32 | −$464.76 | 21 | $68455 | 100% | $671.21 (33.1%) | $319.30 | −$10.22 / −$37.45 | 35% |

Columns: excess = final NAV − final value of the comparison (bp of the $2,000 start); IL (approx.) = excess vs hold − fees + costs (the price-path/LVR part); turnover = USD withdrawn from + deployed into positions; time in range counts hours without any position as not in range; daily excess = Δ(NAV − hold) per UTC day (the partial last day included). Static baselines mint from the hold tokens at the start and pay entry costs; the naive re-centre pays the engine's transition costs (exit, mint, protocol mint fee, approval, rebalancing swap fee + impact).

- **Reading:** the frozen agent did on TEST what it did on TUNE — it exited the start ±5% position in its first cycle ($0.12 of costs) and held the tokens for the rest of the window. TEST was a falling market for HBAR (pool price 0.06960 → 0.04710 USD, -32.3%; hold drawdown 18.1%), in which every LP baseline lost to hold (−$32.47 to −$316.86). Its +$279.11 vs the unmanaged ±5% is the value of *not* being an LP in this window; it is not evidence that the engine manages a range well (see the sensitivity run below).
- Over the TEST window the engine-only agent ended **−$0.12 vs hold** (−1 bp of the $2000 book) and **+$279.11 vs the unmanaged ±5% start**, with 1 switch(es), $0.12 of costs and $0.00 of fees.
- It finished ahead of: Unmanaged ±5% (D1 start); Static V2 ±5% (minted at start); Static V2 ±10% (minted at start); Static V1 full range; Naive re-centre ±5% when out of range.
- It finished behind (or level with): Hold initial tokens.
- Daily risk: the agent's worst day was −$0.12 vs hold (CVaR5 −$0.06), against −$81.33 (CVaR5 −$63.50) for the unmanaged ±5%; max drawdown of the excess-vs-hold series $0.12 vs $315.50.
- Inventory: at the end the agent's book was 39% HBAR by value vs 39% for hold. The engine scores candidates against holding its *current* tokens; after an exit it keeps the token mix the range left it with (it does not rebalance back to the start mix), so part of any excess vs the start-of-window hold is directional HBAR exposure rather than fee income — it is inside the "IL (approx.)" column.
- Consistency check: the agent ledger's unmanaged benchmark and the independently stepped unmanaged baseline differ by $0.000000 at the end.

### Losing cases

The engine-only agent had no losing days beyond its exit cost: its largest daily move vs hold was −$0.12 (day 61, the first-cycle exit), every other day +$0.00 (idle tokens = hold).

The worst TEST days of the unmanaged ±5% start (the losses a passive LP took), with the agent and the naive re-centre on the same days:

| Day | Date | Unmanaged ±5% vs hold | Naive re-centre vs hold | Agent vs hold |
|---:|---|---:|---:|---:|
| 71 | 2026-11-14 | −$81.33 | −$27.53 | +$0.00 |
| 91 | 2026-12-04 | −$45.67 | −$23.14 | +$0.00 |
| 70 | 2026-11-13 | −$45.53 | −$15.05 | +$0.00 |
| 77 | 2026-11-20 | −$35.75 | −$11.83 | +$0.00 |
| 76 | 2026-11-19 | −$35.31 | −$15.30 | +$0.00 |

Worst decisions by counterfactual regret (best candidate in hindsight − chosen, both re-valued on the realized next 24 h; USD relative to holding the decision-time tokens):

| Decision | Time (UTC) | Action | Chosen | Realized | Hold | Best in hindsight | Regret | Forecast mean | Forecast pct |
|---|---|---|---|---:|---:|---|---:|---:|---:|
| `test-engine-only:704` | 2026-12-03T07:00:00Z | HOLD | HOLD | +$0.00 | +$0.00 | V2_W5_F100 | $19.65 | +$0.00 | 50% |
| `test-engine-only:703` | 2026-12-03T06:00:00Z | HOLD | HOLD | +$0.00 | +$0.00 | V2_W5_F100 | $19.31 | +$0.00 | 50% |
| `test-engine-only:699` | 2026-12-03T02:00:00Z | HOLD | HOLD | +$0.00 | +$0.00 | V2_W5_F100 | $19.25 | +$0.00 | 50% |
| `test-engine-only:698` | 2026-12-03T01:00:00Z | HOLD | HOLD | +$0.00 | +$0.00 | V2_W5_F100 | $19.04 | +$0.00 | 50% |
| `test-engine-only:705` | 2026-12-03T08:00:00Z | HOLD | HOLD | +$0.00 | +$0.00 | V2_W5_F100 | $18.80 | +$0.00 | 50% |

### Calibration (TEST, engine-only decisions)

- 718 decisions graded on the realized 24 h after each cycle (the last day of TEST cannot be graded: no data after it). Mean regret $3.72 (median $3.00); mean realized chosen vs hold-tokens −$0.00 per decision against −$0.02 for HOLD.
- Realized outcome inside the forecast 5–95% band: **100%** of 718 (90% if calibrated).
- No chosen candidate had a non-degenerate forecast: after the first cycle the book held only idle tokens, whose HOLD forecast is exactly $0 against its own tokens (realized $0), so the band coverage above is trivially 100%. The mean regret is the hindsight value of the best candidate (typically a fresh range on a calm day) — not achievable ex ante, but it is the opportunity cost of staying idle.
- Fees: realized / forecast for the chosen candidate = **n/a** over 0 decisions with a positive fee forecast ($0.00 vs $0.00 summed over overlapping 24 h horizons).
- Range-exit probability (decisions whose chosen book held a V2 range, n = 0), Brier n/a:

| Forecast P(exit) bin | Decisions | Mean forecast | Observed exit rate |
|---|---:|---:|---:|
| 0.0–0.2 | 0 | n/a | n/a |
| 0.2–0.4 | 0 | n/a | n/a |
| 0.4–0.6 | 0 | n/a | n/a |
| 0.6–0.8 | 0 | n/a | n/a |
| 0.8–1.0 | 0 | n/a | n/a |

Forecast quality of every candidate the engine evaluated (chosen or not), against its realized relative PnL on the same next 24 h (USD vs holding the decision-time tokens; 100% deploy variants and the idle options):

| Candidate | Decisions | Mean forecast | Mean realized | Inside p05–p95 | Below p05 | Above p95 | Mean forecast percentile |
|---|---:|---:|---:|---:|---:|---:|---:|
| HOLD | 718 | −$0.00 | −$0.02 | 100% | 0% | 0% | 50% |
| V1_FULL_F100 | 718 | −$0.31 | −$1.24 | 88% | 8% | 4% | 39% |
| V2_RO_BUY_F100 | 718 | −$0.66 | −$3.98 | 81% | 10% | 9% | 44% |
| V2_RO_SELL_F100 | 718 | −$1.82 | −$0.64 | 89% | 3% | 8% | 52% |
| V2_W10_F100 | 718 | −$1.54 | −$2.73 | 84% | 5% | 11% | 44% |
| V2_W20_F100 | 718 | −$0.92 | −$1.18 | 85% | 5% | 10% | 46% |
| V2_W30_F100 | 718 | −$0.71 | −$0.32 | 85% | 3% | 12% | 51% |
| V2_W5_F100 | 718 | −$2.66 | −$5.29 | 86% | 5% | 9% | 44% |

If the forecasts were calibrated, about 90% of outcomes would fall inside p05–p95, 5% on each side, and the mean percentile would be ≈ 50%. For the centred V2 ranges: coverage 85% on average, 5% below p05 / 10% above p95, mean percentile 46%, mean realized − forecast −$0.92 per decision. Reading: the bands are too narrow; the centre is optimistic (realized below forecast on average).

## Sensitivity (not frozen, not used for any decision)

The frozen configuration exits to idle tokens and never deploys, so the TEST row above says nothing about how the engine manages a range. For context only, the best-ranked TUNE combo(s) that *do* deploy were also run on TEST after the frozen run (same loop, triggers, fee calibration and paths). These runs were not looked at before freezing and do not change the frozen parameters; picking a configuration from this table would be selection on the test window.

- `test-sensitivity-c17` — λ = 0.1, buffer floor $5, widths ±5% ±10% ±20% ±30%: **+$27.20 vs hold** (+136 bp), **+$306.43 vs unmanaged**, fees $5.19, costs $0.53, 3 switches, turnover $5916, time in range 3%, max DD $343.52, max DD vs hold $7.75, daily mean +$0.88 / CVaR5 −$2.55, objective -0.396 $/day; inventory at the end 36% HBAR vs 39% for hold. Its last switch was an exit to idle tokens (RESERVE, 2026-11-09T02:00:00Z) with the excess vs hold at +$5.42; the remaining +$21.79 accrued while it held idle tokens with a different HBAR/USDC mix than hold — inventory drift, not fees. Decisions with a real forecast spread: 20, inside the 5–95% band 100%, fees realized/forecast 0.650.

## What the LLM run will add (pending)

- Not run in this session: it spends money and needs an Anthropic API key plus an explicit go-ahead. `npx tsx scripts/replay.ts test --llm` refuses the stub provider and a missing key, prints the call count (taken from the engine-only run's decision-step triggers) and the cost estimate, and needs `--yes`. It runs the same loop, frozen parameters and triggers with anonymized prompts (no dates, no asset names), stores every LLM output verbatim, and adds an `agent_llm` row to the table above.
- What it measures: the LLM can only pick a vetted candidate or veto (HOLD); an EXECUTE must still beat HOLD by the engine buffer, so the difference to the engine-only row is the value (or cost) of its vetoes and of choosing among near-equal candidates. Before that, `prompt-dev --n 150` (prompt iteration on sampled TUNE points) and `ab --n 50 --models claude-haiku-5-5,claude-sonnet-5-5` (D8: agreement with the engine, validation failures, cited-figure warnings, cost, latency) are ready and guarded the same way.

## Open issues found by the replay

- **No "rebalance to the start mix" action.** After an exit the book keeps whatever token mix the range left it with; the engine (scored vs its current tokens) never sees the resulting directional exposure, which dominated several TUNE outcomes (± $90–240 vs hold with ≤ 11 switches). A candidate that swaps back to a target mix, or scoring against the start-of-window tokens, would remove it.
- **Fee forecasts are optimistic.** Even after the 0.794 scalar, the chosen candidates realized 0.37× their forecast fees on TUNE (bootstrapped volume after volume spikes, time in range, and winner's-curse selection of high-forecast candidates). The engine therefore over-rates ranges whenever it is allowed to deploy (λ ≤ 0.25).
- **The tuning objective selects inaction.** With daily CVaR5 weighted 0.5, every deploying configuration lost to "exit and hold" on TUNE. Whether the LLM layer or a better fee/inventory model changes that can only be judged on a new out-of-sample window: the TEST window has now been used.

## Caveats

- Fees are computed per real swap with the active liquidity at that swap plus our own; the book is ~0.07% of pool TVL and its own price impact on the pool is ignored. Collected HBAR fees are revalued at the mark price.
- Costs: testnet-measured gas/HTS fees valued at the pool price (no oracle series in history), 0.15% swap fee and a linear 2 bp per $1k impact model.
- One 30.9-day TEST window is a single market path: a few large moves dominate the result, and the TUNE-selected parameters are weakly identified (see the top-5 spread). Treat the TEST table as evidence about behaviour, not as an expected return.

## Reproduce

```
npx tsx scripts/replay.ts tune            # TUNE grid → data/replay/tune.json, config/frozen-params.json
npx tsx scripts/replay.ts test            # engine-only TEST run (replay-test) + this file
npx tsx scripts/replay.ts baselines       # baselines as replay-baseline runs (dashboard)
npx tsx scripts/replay.ts report test-engine-only
npx tsx scripts/replay.ts test --llm      # full agent: needs ANTHROPIC_API_KEY, prints the estimate, then --yes
```
