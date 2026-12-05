# LiquidityOS — REPLAY results (v2: base agent + earning mode)

> **REPLAY.** Every number below is simulated by running the same agent loop that runs live on historical **mainnet** data (SaucerSwap V2 pools 9 and 2, V1 pairs 160 and 156, LARI and farm incentive history, native staking), deciding only on information available at each step, with the same per-swap fee accrual, incentive accrual and cost rules as the paper ledger. It is a paper result for a $2,000 pot in USD — **not profit**, and not a prediction of future results.

Generated 2026-12-05T14:07:12Z by `npx tsx scripts/replay.ts` (base: tune → test; earning: earn tune → earn validate → freeze → earn baselines → holdout base / earn).

## Windows

| Window | From (UTC) | To (UTC) | Days | Data floor (nothing older is read) | Use |
|---|---|---|---:|---|---|
| WARMUP_A | 2026-06-06T00:00:00Z | 2026-06-13T00:00:00Z | 7.00 | — | history for the first holdout decisions |
| HOLDOUT | 2026-06-13T00:00:00Z | 2026-09-05T00:00:00Z | 84.00 | 2026-06-06 | untouched until the final frozen runs (backward holdout) |
| WARMUP_B | 2026-09-05T00:00:00Z | 2026-09-12T00:00:00Z | 7.00 | — | history for the first TUNE decisions |
| TUNE | 2026-09-12T00:00:00Z | 2026-11-04T00:00:00Z | 53.00 | 2026-09-05 | earning grid search (engine only); = the base TUNE window |
| VALIDATE (= base TEST) | 2026-11-04T00:00:00Z | 2026-12-04T21:00:00Z | 30.88 | 2026-09-05 | check the tuned earning params; = the base TEST window (already seen) |

- The HOLDOUT **precedes** the development data in time (a backward holdout): the cache was extended back to 2026-06-06 after the base agent had been tuned and tested on 2026-09-05 → 2026-12-04. Nothing in the HOLDOUT influenced a design or parameter choice; each frozen configuration runs on it once and is reported as is. Development runs read no data before 2026-09-05 (a data floor on every series and lookback: returns, hourly returns, liquidity models, LARI history), exactly what the base replays saw before the backfill.
- Base TEST / VALIDATE ends at a fixed 2026-12-04 21:00 UTC (no longer "the last complete hour of data"), so the base results are reproducible while the cache grows.

## Part A — base agent (earning mode off)

Unchanged from v1 (TUNE grid and TEST run on 2026-09-05 → 2026-12-04, before the HOLDOUT existed), followed by the base agent's first HOLDOUT run.

### Windows

| Window | Replay days | From (UTC) | To (UTC) | What runs |
|---|---|---|---|---|
| Warm-up | 1–7 | 2026-09-05T00:00:00Z | 2026-09-12T00:00:00Z | nothing is decided: the engine needs 7 days of 5-minute returns |
| TUNE | 8–60 | 2026-09-12T00:00:00Z | 2026-11-04T00:00:00Z | engine-only grid search (24 combos), fee-calibration scalar |
| TEST | 61–90.9 | 2026-11-04T00:00:00Z | 2026-12-04T21:00:00Z | frozen parameters, out of sample: engine-only run (done) and full agent with the LLM (pending API key) |

History cache: 52,580 pool-9 and 52,580 pool-160 5-minute candles, 910,085 pool-9 Swap events (2026-09-05 → 2026-12-04). Hourly decision cycles, 5-minute out-of-range checks (early cycle when the book leaves its range), 24 h grading horizon. Every strategy starts with the same $2,000 at the window's first price; "hold" = the start position's token amounts held.

### Frozen parameters and how they were chosen

- **Grid (TUNE only, engine only):** λ ∈ {0, 0.1, 0.25, 0.5} × switch-buffer floor ∈ {$0.5, $2, $5} × candidate widths ∈ {±2/5/10/20%, ±5/10/20/30%} = 24 full replays of the 53-day TUNE window, 2000 Monte Carlo paths each (same as TEST, not reduced), 8 parallel processes, 37.6 min wall time (above the ≈20 min target: the 8-core machine was shared with other heavy processes, load average ≈ 26). Everything else at the engine defaults (24 h horizon, deploy 50%/100%, buffer = max(floor, 3 × MC noise), no reserve floor).
- **Objective:** mean(daily excess vs hold) − 0.5 · max(0, −CVaR5(daily excess)), USD/day; daily excess = Δ(NAV − hold) per UTC day. It is the engine's own risk-adjusted score at daily resolution; it does not look at grades.
- Tune runs use the stub decision step (it executes exactly the engine's SWITCH recommendations) with the hourly heartbeat off: with the stub a heartbeat never changes a decision, it only stores prompts. The TEST runs use the live trigger set (switch, out of range, anomaly, hourly heartbeat).

Top 5 of the grid (TUNE, REPLAY):

| Rank | Combo | Objective $/day | Mean daily excess | Daily CVaR5 | vs hold | vs unmanaged | Fees | Costs | Switches | Time in range |
|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | #0 λ=0 buf=$0.5 W=2/5/10/20% | -0.024 | −$0.002 | −$0.04 | −$0.13 | −$46.60 | $0.00 | $0.13 | 1 | 0% |
| 2 | #1 λ=0 buf=$2 W=2/5/10/20% | -0.024 | −$0.002 | −$0.04 | −$0.13 | −$46.60 | $0.00 | $0.13 | 1 | 0% |
| 3 | #3 λ=0.1 buf=$0.5 W=2/5/10/20% | -0.024 | −$0.002 | −$0.04 | −$0.13 | −$46.60 | $0.00 | $0.13 | 1 | 0% |
| 4 | #4 λ=0.1 buf=$2 W=2/5/10/20% | -0.024 | −$0.002 | −$0.04 | −$0.13 | −$46.60 | $0.00 | $0.13 | 1 | 0% |
| 5 | #5 λ=0.1 buf=$5 W=2/5/10/20% | -0.024 | −$0.002 | −$0.04 | −$0.13 | −$46.60 | $0.00 | $0.13 | 1 | 0% |
| … | worst: #14 λ=0 buf=$5 W=5/10/20/30% | -36.408 | +$0.888 | −$74.59 | +$47.09 | +$0.61 | $14.90 | $0.13 | 1 | 6% |

- **Frozen:** λ = 0, buffer floor = $0.5, widths = ±2%, ±5%, ±10%, ±20%, paths = 2000, fee calibration = 1 (`config/frozen-params.json`, frozen 2026-12-05T02:32:42.750Z, from run `tune-main-c00`).
- **What the frozen configuration does:** #0, #1, #3, #4, #5, #6, #7, #8, #9, #10, #11, #12, #13, #15, #16, #17, #18, #19, #20, #21, #22, #23 behave identically on TUNE — they exit the start ±5% position to idle tokens in the first cycle (cost $0.13) and never deploy again (at no later hour did any candidate beat HOLD by the switching buffer after costs), so the objective is ≈ 0; the tie is broken by the lowest index. Every configuration that deploys scored below it: their best mean daily excess (+$0.89/day) is outweighed by their worst days (daily CVaR5 between −$74.59 and −$74.59). With this objective, TUNE says "do not provide liquidity"; this matches the PRD's expected regime (fees covered only ~0.64 of LVR) but it means the frozen agent is a do-nothing policy, not a range manager.
- **Inventory drift on TUNE:** several deploying configurations ended far from hold with only a few switches (e.g. ): after a short range episode the engine exits to idle tokens with whatever HBAR/USDC mix the range left, and then carries that directional exposure for weeks. The engine scores against holding its *current* tokens, so it never sees this drift; the window-level benchmark (initial tokens) does.
- **Fee calibration (TUNE):** at each of 1249 TUNE hours a ±5% $2,000 range centred on the price was held for the 24 h engine horizon; the engine's fee formula on the realized path (5-minute candle volume × 0.15% × 0.75 LP share × ℓ/(L+ℓ) on in-range candle closes, with the liquidity input known at the decision hour) predicted $10843.55, the per-swap fees the ledger credits to the same positions were $10557.76 → ratio **0.974** (weekly 0.94, 0.95, 0.97, 1.01, 1.09, 1.00, 0.92, 0.87; overlapping horizons). Volume and price path are the realized ones on both sides (swap input / candle volume = 0.9980), so the ratio measures only the fee-rate model (liquidity share, in-range rule). Decision: realized/modeled = 0.974 is within ±10% of 1 (7 full weeks 0.922–1.089, t = -0.9): not applied.
- *Disclosure:* the first draft of the decision rule required every TUNE week to be on the same side of 1; one week at 1.012 failed it although the pooled bias was −21%, so the rule was changed to a t-test on weekly log-ratios (|t| ≥ 2) before the grid ran. During development the same scan was also printed once for the TEST window (ratio ≈ 0.82); it was not used for the decision, which rests on TUNE alone.
- Cross-check from the decision grades of all 24 TUNE runs (calibration applied): the chosen candidate's forecast fees vs the fees it realized over the next 24 h, pooled over 194 decisions with a fee forecast: realized/forecast = **1.083** ($960 vs $886; overlapping horizons). This mixes the fee-rate calibration with the path forecast (time in range, volume) — the scalar only fixes the former.

### TEST results (out of sample)

Window 2026-11-04T00:00:00Z → 2026-12-04T21:00:00Z (30.88 days), run `test-engine-only`: 741 cycles (0 early), 1 executed switch(es), 741 decision-step calls (stub), 718 decisions graded, 127 s.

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

#### Losing cases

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
| `test-engine-only:703` | 2026-12-03T06:00:00Z | HOLD | HOLD | +$0.00 | +$0.00 | V2_W2_F100 | $25.33 | +$0.00 | 50% |
| `test-engine-only:705` | 2026-12-03T08:00:00Z | HOLD | HOLD | +$0.00 | +$0.00 | V2_W2_F100 | $24.12 | +$0.00 | 50% |
| `test-engine-only:704` | 2026-12-03T07:00:00Z | HOLD | HOLD | +$0.00 | +$0.00 | V2_W2_F100 | $24.01 | +$0.00 | 50% |
| `test-engine-only:699` | 2026-12-03T02:00:00Z | HOLD | HOLD | +$0.00 | +$0.00 | V2_W2_F100 | $22.39 | +$0.00 | 50% |
| `test-engine-only:697` | 2026-12-03T00:00:00Z | HOLD | HOLD | +$0.00 | +$0.00 | V2_W2_F100 | $22.33 | +$0.00 | 50% |

#### Calibration (TEST, engine-only decisions)

- 718 decisions graded on the realized 24 h after each cycle (the last day of TEST cannot be graded: no data after it). Mean regret $5.42 (median $4.30); mean realized chosen vs hold-tokens −$0.00 per decision against −$0.02 for HOLD.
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

| Candidate | Decisions | Mean forecast | Mean realized | Inside p05–p95 | Below p05 | Above p95 | Mean forecast percentile | Fees realized / forecast |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| HOLD | 718 | −$0.00 | −$0.02 | 100% | 0% | 0% | 50% | 1.353 |
| V1_FULL_F100 | 718 | −$0.32 | −$1.24 | 89% | 7% | 4% | 39% | 1.075 |
| V2_RO_BUY_F100 | 718 | −$2.37 | −$3.98 | 80% | 8% | 12% | 50% | 1.428 |
| V2_RO_SELL_F100 | 718 | −$1.71 | −$0.64 | 90% | 4% | 7% | 51% | 0.667 |
| V2_W10_F100 | 718 | −$2.28 | −$2.73 | 83% | 6% | 11% | 50% | 1.081 |
| V2_W2_F100 | 718 | −$7.60 | −$8.87 | 86% | 6% | 8% | 49% | 1.028 |
| V2_W20_F100 | 718 | −$1.29 | −$1.18 | 81% | 5% | 14% | 52% | 1.077 |
| V2_W5_F100 | 718 | −$4.25 | −$5.29 | 83% | 6% | 11% | 49% | 1.050 |

Fees realized / forecast is pooled over every evaluation of the candidate (chosen or not), so it measures the fee model without the winner's curse of the chosen-candidate ratio above.

If the forecasts were calibrated, about 90% of outcomes would fall inside p05–p95, 5% on each side, and the mean percentile would be ≈ 50%. For the centred V2 ranges: coverage 83% on average, 6% below p05 / 11% above p95, mean percentile 50%, mean realized − forecast −$0.66 per decision. Reading: the bands are too narrow; the centre is roughly unbiased.

### What the LLM run will add (pending)

- Not run in this session: it spends money and needs an Anthropic API key plus an explicit go-ahead. `npx tsx scripts/replay.ts test --llm` refuses the stub provider and a missing key, prints the call count (taken from the engine-only run's decision-step triggers) and the cost estimate, and needs `--yes`. It runs the same loop, frozen parameters and triggers with anonymized prompts (no dates, no asset names), stores every LLM output verbatim, and adds an `agent_llm` row to the table above.
- What it measures: the LLM can only pick a vetted candidate or veto (HOLD); an EXECUTE must still beat HOLD by the engine buffer, so the difference to the engine-only row is the value (or cost) of its vetoes and of choosing among near-equal candidates. Before that, `prompt-dev --n 150` (prompt iteration on sampled TUNE points) and `ab --n 50 --models claude-haiku-5-5,claude-sonnet-5-5` (D8: agreement with the engine, validation failures, cited-figure warnings, cost, latency) are ready and guarded the same way.

### Open issues found by the replay

- **No "rebalance to the start mix" action.** After an exit the book keeps whatever token mix the range left it with; the engine (scored vs its current tokens) never sees the resulting directional exposure, which dominated several TUNE outcomes (± $90–240 vs hold with ≤ 11 switches). A candidate that swaps back to a target mix, or scoring against the start-of-window tokens, would remove it.
- **Fee forecasts are roughly unbiased.** With no calibration scalar, the chosen candidates realized 1.08× their forecast fees on TUNE. engine-1.0.0 forecast fees about 2.7× too high (a fixed-in-price liquidity profile with transient thin spots, and volumes not rescaled with volatility); the grades exposed it and engine-1.1.0 fixed it (see git history).
- **The tuning objective selects inaction.** With daily CVaR5 weighted 0.5, every deploying configuration lost to "exit and hold" on TUNE. Whether the LLM layer or a better fee/inventory model changes that can only be judged on a new out-of-sample window: the TEST window has now been used.

### Caveats

- Fees are computed per real swap with the active liquidity at that swap plus our own; the book is a price taker: a $2,000 ±5% position is about 0.5% of pool 9's active liquidity at the price (median; up to ~3.6% at the thinnest moments), and its effect on the price path (a slightly deeper pool damping other traders' impact) is not modeled. Its own rebalancing swaps pay fee + estimated impact as a cost. Collected HBAR fees are revalued at the mark price.
- Costs: testnet-measured gas/HTS fees valued at the pool price (no oracle series in history), 0.15% swap fee and a linear 2 bp per $1k impact model.
- One 30.9-day TEST window is a single market path: a few large moves dominate the result, and the TUNE-selected parameters are weakly identified (see the top-5 spread). Treat the TEST table as evidence about behaviour, not as an expected return.

### Reproduce

```
npx tsx scripts/replay.ts tune            # TUNE grid → data/replay/tune.json, config/frozen-params.json
npx tsx scripts/replay.ts test            # engine-only TEST run (replay-test) + this file
npx tsx scripts/replay.ts baselines       # baselines as replay-baseline runs (dashboard)
npx tsx scripts/replay.ts report test-engine-only
npx tsx scripts/replay.ts test --llm      # full agent: needs ANTHROPIC_API_KEY, prints the estimate, then --yes
```

### Base agent on the HOLDOUT (frozen base params, engine only — first and only run)

Run `holdout-base-engine-only`: 2026-06-13T00:00:00Z → 2026-09-05T00:00:00Z (84.0 days), 2016 cycles (0 early), 1 executed switch(es), 2016 decision-step calls (stub, hourly heartbeat), 2016 graded, 955 s. Pool price 0.07782 → 0.07825 USD per HBAR (0.6%).

| Strategy | vs hold | vs unmanaged | Fees | Costs | IL (approx.) | Switches | Time in range | Max DD |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| **Agent, engine only** (stub decision step) | +$26.40 (+132 bp) | −$149.53 | $26.60 | $0.32 | +$0.13 | 1 | 100% | $283.86 |
| Hold initial tokens | +$0.00 (+0 bp) | −$175.94 | $0.00 | $0.00 | +$0.00 | 0 | 0% | $279.78 |
| Unmanaged ±5% (D1 start) | +$175.94 (+880 bp) | +$0.00 | $176.24 | $0.00 | −$0.31 | 0 | 32% | $381.53 |
| Static V2 ±5% (minted at start) | +$175.64 (+878 bp) | −$0.30 | $176.22 | $0.27 | −$0.31 | 1 | 32% | $381.48 |
| Static V2 ±10% (minted at start) | +$167.69 (+838 bp) | −$8.25 | $168.32 | $0.34 | −$0.29 | 1 | 57% | $338.29 |
| Static V1 full range | +$26.54 (+133 bp) | −$149.39 | $26.60 | $0.19 | +$0.13 | 1 | 100% | $283.88 |
| Naive re-centre ±5% when out of range | −$288.14 (−1441 bp) | −$464.08 | $437.48 | $45.62 | −$680.00 | 24 | 100% | $432.49 |


## Part B — earning mode (research/12)

One pot (the same D1 start as the base agent: $2,000 in a ±5% pool-9 range, idle HBAR natively staked) managed across pool 9, V1 160, pool 2 (SAUCE/HBAR, main LARI) and V1 156 (farm) under the owner mandate (USD share 50% ± 10%, SAUCE share ≤ 25%), earning swap fees, SaucerSwap incentives and staking. Candidates are scored against holding the current tokens with SAUCE valued as HBAR; score = mean − λ·max(0, −CVaR5); a switch needs best − HOLD > buffer. Engine `earn-1.0.0`.

### Tuning grid (TUNE, engine only)

- **Grid:** λ ∈ {0, 0.1, 0.25, 0.5} × incentive haircut ∈ {0, 0.25, 0.5} × switch-buffer floor ∈ {$0.5, $2} = 24 full earning replays of the 53-day TUNE window (2000 Monte Carlo paths, 8 parallel processes, 72.0 min). Fixed: pool-2 widths ±1/2/5%, SAUCE-family deploy 25/50% of NAV, V1 156 included; all else at the defaults (24 h horizon, HU widths ±2/5/10/20%, buffer = max(floor, 3 × MC noise)).
- **Objective:** mean(daily excess vs hold) − 0.5 · max(0, −CVaR5(daily excess)), USD/day; daily excess = Δ(NAV − hold) per UTC day (identical to the base tuner). Excess vs the naive farmer (pool-2 ±1%, 25% of NAV, re-centred whenever out of range) is reported alongside.
- Tune runs use the stub decision step (it executes exactly the engine's SWITCH recommendations) with the call-policy heartbeat off (with the stub a heartbeat never changes a decision). Data floor 2026-09-05.

| Rank | Combo | Objective $/day | Mean daily | Daily CVaR5 | vs hold | vs farmer | Fees | Incentives | Staking | Costs | Price effect | Deployed | Pool-2 held | Switches |
|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | #23 λ=0.5 haircut=0.5 buf=$2 | -5.575 | +$0.118 | −$11.39 | +$6.27 | −$79.59 | $41.19 | $84.85 | $1.72 | $32.00 | −$89.49 | 15% | 31% | 13 |
| 2 | #22 λ=0.5 haircut=0.5 buf=$0.5 | -5.734 | +$0.042 | −$11.55 | +$2.20 | −$83.67 | $41.08 | $81.23 | $1.73 | $37.77 | −$84.07 | 15% | 31% | 18 |
| 3 | #18 λ=0.5 haircut=0 buf=$0.5 | -7.242 | −$0.139 | −$14.21 | −$7.35 | −$93.22 | $43.40 | $88.37 | $1.70 | $52.24 | −$88.59 | 15% | 31% | 30 |
| 4 | #20 λ=0.5 haircut=0.25 buf=$0.5 | -7.257 | −$0.025 | −$14.46 | −$1.34 | −$87.21 | $41.49 | $86.17 | $1.72 | $43.30 | −$87.41 | 15% | 31% | 23 |
| 5 | #21 λ=0.5 haircut=0.25 buf=$2 | -7.649 | −$0.011 | −$15.28 | −$0.59 | −$86.46 | $44.45 | $87.80 | $1.71 | $41.15 | −$93.40 | 15% | 31% | 17 |
| 6 | #19 λ=0.5 haircut=0 buf=$2 | -7.930 | −$0.020 | −$15.82 | −$1.07 | −$86.94 | $49.02 | $90.70 | $1.71 | $44.38 | −$98.12 | 16% | 31% | 19 |
| 7 | #16 λ=0.25 haircut=0.5 buf=$0.5 | -8.537 | −$0.054 | −$16.97 | −$2.88 | −$88.75 | $43.38 | $88.16 | $1.71 | $36.09 | −$100.04 | 15% | 31% | 14 |
| 8 | #17 λ=0.25 haircut=0.5 buf=$2 | -14.109 | −$0.438 | −$27.34 | −$23.21 | −$109.08 | $42.22 | $85.32 | $1.66 | $33.90 | −$118.50 | 16% | 31% | 13 |
| 24 | worst: #11 λ=0.1 haircut=0.5 buf=$2 | -40.567 | −$2.324 | −$76.49 | −$123.19 | −$209.05 | $37.37 | $68.16 | $1.47 | $29.77 | −$200.41 | 16% | 32% | 11 |

The top-5 objectives span 2.074 $/day over one 53-day market path: the choice inside the top group is weakly identified.

Earning baselines on TUNE (same ledger, same path):

| Strategy | vs hold | vs unmanaged | Fees | Incentives | Staking | Costs | Price effect | Max DD | Switches / re-centres | Mandate ok | Ex-incentive vs hold |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Hold initial tokens | +$0.00 (+0 bp) | −$46.47 (−232 bp) | $0.00 | $0.00 | $0.000 | $0.00 | +$0.00 | $800.99 (29.4%) | 0 | 98% | +$0.00 |
| Unmanaged ±5% pool 9 (D1 start) | +$46.47 (+232 bp) | +$0.00 (+0 bp) | $85.85 | $0.00 | $0.000 | $0.00 | −$39.38 | $134.35 (6.5%) | 0 | 6% | +$46.47 |
| Untouched pot (D1 in the earning ledger: + pool-9 LARI + staking) | +$57.66 (+288 bp) | +$11.19 (+56 bp) | $85.85 | $11.19 | $0.000 | $0.00 | −$39.38 | $134.71 (6.4%) | 0 | 6% | +$46.47 |
| Idle + staked (D1 exited at t0, HBAR staked) | +$2.36 (+12 bp) | −$44.12 (−221 bp) | $0.00 | $0.00 | $2.485 | $0.13 | −$0.00 | $800.25 (29.3%) | 1 | 98% | +$2.36 |
| Static pool-2 ±1%, 25% of NAV | −$79.83 (−399 bp) | −$126.30 (−632 bp) | $0.96 | $5.63 | $1.208 | $1.27 | −$86.37 | $658.61 (26.2%) | 1 | 76% | −$85.46 |
| Static pool-2 ±2%, 25% of NAV | −$79.17 (−396 bp) | −$125.64 (−628 bp) | $1.18 | $5.09 | $1.208 | $1.26 | −$85.38 | $659.05 (26.2%) | 1 | 78% | −$84.26 |
| Naive farmer: pool-2 ±1%, re-centred when out of range | +$85.87 (+429 bp) | +$39.40 (+197 bp) | $84.09 | $203.08 | $1.184 | $83.37 | −$119.11 | $632.27 (24.0%) | 56 | 100% | −$117.22 |
| Static V1 156 full range + farm, 25% of NAV | −$41.80 (−209 bp) | −$88.27 (−441 bp) | $0.92 | $3.20 | $1.208 | $1.24 | −$45.89 | $717.22 (27.5%) | 1 | 100% | −$45.00 |

### Frozen earning parameters and why

- **Frozen:** λ = 0.5, incentive haircut = 0.5, buffer floor = $2, pool-2 widths ±1/2/5%, SAUCE-family deploy 25/50%, V1 156 on, staking on, mandate 50% ± 10% USD / SAUCE ≤ 25%, 2000 paths; call policy {"onSwitch":true,"onNearTie":true,"onOutOfRange":true,"onAnomaly":true,"onMandateDrift":true,"onEpochChange":true,"heartbeatSec":21600,"heartbeatSlackSec":60,"driftTolerance":0.05} (`config/frozen-earn-params.json`, frozen 2026-12-05T13:38:45.907Z, from `earn-tune-main-c23`).
- **Why:** it is the TUNE-best combo by the base objective (rank 1, -5.575 $/day; +$6.27 vs hold, −$79.59 vs the naive farmer on TUNE). The rule was fixed before the grid ran: freeze the TUNE-best, report VALIDATE as a check, never pick on VALIDATE, never look at the HOLDOUT before freezing.

### VALIDATE check (top 3 TUNE combos, engine only, frozen call policy)

| TUNE rank | Combo | Objective $/day | vs hold | vs unmanaged | vs farmer | Fees | Incentives | Staking | Costs | Max DD | Deployed | Switches | LLM-call triggers |
|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | #23 λ=0.5 haircut=0.5 buf=$2 | 0.003 | +$0.90 | +$280.13 | −$115.83 | $0.00 | $0.00 | $1.02 | $0.12 | $370.51 | 0% | 1 | 124 / 741 cycles |
| 2 | #22 λ=0.5 haircut=0.5 buf=$0.5 | 0.003 | +$0.90 | +$280.13 | −$115.83 | $0.00 | $0.00 | $1.02 | $0.12 | $370.51 | 0% | 1 | 124 / 741 cycles |
| 3 | #18 λ=0.5 haircut=0 buf=$0.5 | -2.811 | −$7.12 | +$272.11 | −$123.86 | $13.50 | $17.06 | $0.40 | $8.85 | $379.30 | 30% | 10 | 459 / 746 cycles |

- Order on VALIDATE by objective: TUNE ranks 1 > 2 > 3 (the TUNE-best is also best of the three here). VALIDATE is the base TEST window, already seen during base development, so it is a consistency check, not an out-of-sample result.

Earning baselines on VALIDATE:

| Strategy | vs hold | vs unmanaged | Fees | Incentives | Staking | Costs | Price effect | Max DD | Switches / re-centres | Mandate ok | Ex-incentive vs hold |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Hold initial tokens | +$0.00 (+0 bp) | +$279.23 (+1396 bp) | $0.00 | $0.00 | $0.000 | $0.00 | +$0.00 | $371.44 (18.1%) | 0 | 98% | +$0.00 |
| Unmanaged ±5% pool 9 (D1 start) | −$279.23 (−1396 bp) | +$0.00 (+0 bp) | $34.05 | $0.00 | $0.000 | $0.00 | −$313.28 | $643.85 (31.7%) | 0 | 1% | −$279.23 |
| Untouched pot (D1 in the earning ledger: + pool-9 LARI + staking) | −$270.68 (−1353 bp) | +$8.55 (+43 bp) | $34.05 | $8.55 | $0.000 | $0.00 | −$313.28 | $636.46 (31.3%) | 0 | 1% | −$279.23 |
| Idle + staked (D1 exited at t0, HBAR staked) | +$0.90 (+5 bp) | +$280.13 (+1401 bp) | $0.00 | $0.00 | $1.024 | $0.12 | −$0.00 | $370.51 (18.1%) | 1 | 98% | +$0.90 |
| Static pool-2 ±1%, 25% of NAV | +$20.15 (+101 bp) | +$299.38 (+1497 bp) | $6.00 | $13.70 | $0.498 | $1.25 | +$1.21 | $347.02 (17.0%) | 1 | 96% | +$6.45 |
| Static pool-2 ±2%, 25% of NAV | +$21.53 (+108 bp) | +$300.77 (+1504 bp) | $5.49 | $14.76 | $0.498 | $1.25 | +$2.03 | $345.73 (16.9%) | 1 | 97% | +$6.77 |
| Naive farmer: pool-2 ±1%, re-centred when out of range | +$116.74 (+584 bp) | +$395.97 (+1980 bp) | $39.13 | $130.90 | $0.451 | $34.07 | −$19.67 | $264.94 (13.0%) | 30 | 100% | −$14.16 |
| Static V1 156 full range + farm, 25% of NAV | +$16.02 (+80 bp) | +$295.25 (+1476 bp) | $0.34 | $1.78 | $0.498 | $1.23 | +$14.64 | $351.24 (17.2%) | 1 | 99% | +$14.24 |

### HOLDOUT result (frozen earning params, engine only — first and only run)

Run `holdout-earn-engine-only`: 2026-06-13T00:00:00Z → 2026-09-05T00:00:00Z (84 days), 2020 cycles (4 early), 6 executed switch(es), 346 decision-step calls under the frozen call policy (SWITCH 6, NEAR_TIE 1, HEARTBEAT 329, MANDATE_DRIFT 7, EPOCH_CHANGE 6, OUT_OF_RANGE 7), 2020 graded, 7.4 min. Prices: HBAR 0.07782 → 0.07825 USD (0.6%), SAUCE 0.2057 → 0.1778 HBAR (-13.6%). Data floor 2026-06-06T00:00:00Z.

| Strategy | vs hold | vs unmanaged | Fees | Incentives | Staking | Costs | Price effect | Max DD | Switches / re-centres | Mandate ok | Ex-incentive vs hold |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **Earning agent, engine only** | +$82.91 (+415 bp) | −$93.03 (−465 bp) | $25.09 | $117.63 | $3.415 | $13.85 | −$49.38 | $257.64 (12.2%) | 6 | 90% | −$34.72 |
| Base agent (frozen base params, same window) | +$26.40 (+132 bp) | −$149.53 (−748 bp) | $26.60 | — | — | $0.32 | +$0.13 | $283.86 (13.6%) | 1 | — | +$26.40 |
| Hold initial tokens | +$0.00 (+0 bp) | −$175.94 (−880 bp) | $0.00 | $0.00 | $0.000 | $0.00 | +$0.00 | $279.78 (13.4%) | 0 | 100% | +$0.00 |
| Unmanaged ±5% pool 9 (D1 start) | +$175.94 (+880 bp) | +$0.00 (+0 bp) | $176.24 | $0.00 | $0.000 | $0.00 | −$0.31 | $381.53 (18.5%) | 0 | 8% | +$175.94 |
| Untouched pot (D1 in the earning ledger: + pool-9 LARI + staking) | +$210.24 (+1051 bp) | +$34.30 (+172 bp) | $176.24 | $34.30 | $0.000 | $0.00 | −$0.31 | $374.80 (18.1%) | 0 | 8% | +$175.94 |
| Idle + staked (D1 exited at t0, HBAR staked) | +$3.91 (+20 bp) | −$172.02 (−860 bp) | $0.00 | $0.00 | $4.050 | $0.14 | −$0.00 | $278.89 (13.4%) | 1 | 100% | +$3.91 |
| Static pool-2 ±1%, 25% of NAV | −$48.99 (−245 bp) | −$224.92 (−1125 bp) | $3.33 | $14.18 | $1.969 | $1.29 | −$67.18 | $295.60 (14.1%) | 1 | 93% | −$63.17 |
| Static pool-2 ±2%, 25% of NAV | −$49.08 (−245 bp) | −$225.01 (−1125 bp) | $3.17 | $13.13 | $1.969 | $1.28 | −$66.06 | $286.33 (13.7%) | 1 | 96% | −$62.20 |
| Naive farmer: pool-2 ±1%, re-centred when out of range | +$238.35 (+1192 bp) | +$62.42 (+312 bp) | $64.94 | $301.18 | $1.982 | $36.57 | −$93.18 | $233.47 (11.1%) | 29 (28 re-centres) | 100% | −$62.82 |
| Static V1 156 full range + farm, 25% of NAV | −$27.56 (−138 bp) | −$203.50 (−1017 bp) | $0.91 | $6.21 | $1.969 | $1.26 | −$35.39 | $283.63 (13.6%) | 1 | 100% | −$33.77 |

Columns: excess = final NAV − final value of the comparison (bp of the $2,000 start). Fees / incentives / staking = lifetime earnings valued at the final mark; price effect = excess vs hold − fees − incentives − staking + costs (LVR / divergence, SAUCE-vs-HBAR moves, the token mix after switches, revaluation of collected reward tokens). Ex-incentive = excess vs hold − incentives (first order). Mandate ok = share of hourly marks inside the mandate (USD 50% ± 10%, SAUCE ≤ 25%). The base agent row is in base terms (no incentives, no staking; its fees column is pool-9/V1-160 fees); its hold and unmanaged benchmarks are identical to the earning ledger's by construction.

- **Reading:** over the 84-day HOLDOUT the frozen earning agent ended **+$82.91 vs hold** (+415 bp) and **−$93.03 vs the unmanaged ±5% start**, against +$26.40 vs hold for the base agent on the same window; 6 switch(es), $13.85 of transition costs, $25.09 of fees, $117.63 of incentives, $3.415 of staking, price effect −$49.38.
- Ahead of: hold, idle_staked, static_p2_w1, static_p2_w2, static_v156.
- Behind or level with: unmanaged_w5, pot_untouched, farmer_p2_w1.
- Consistency: the agent ledger's hold / unmanaged benchmarks and the independently stepped baselines differ by $0.000000 / $0.000000 at the end.
- What it did: 2026-06-13 00:00 RESERVE+P2_W1_F50 (SWITCH+NEAR_TIE+HEARTBEAT, cost $2.16); 2026-06-15 00:00 HOLD+P2_W1_F50 (SWITCH, cost $1.89); 2026-06-17 19:40 HOLD+P2_W1_F50 (SWITCH+OUT_OF_RANGE, cost $2.12); 2026-06-22 15:05 HOLD+P2_W1_F50 (SWITCH+OUT_OF_RANGE, cost $2.17); 2026-07-01 16:05 HOLD+P2_W1_F50 (SWITCH+OUT_OF_RANGE, cost $2.04); 2026-07-02 02:00 HOLD+SH_EXIT (SWITCH+OUT_OF_RANGE+MANDATE_DRIFT, cost $3.47).
- *Disclosure:* the earning HOLDOUT run was started twice. The first attempt (2026-12-05 ≈13:40 UTC) was stopped at cycle ≈523 of 2,020, before any report existed, because the earning grader re-validated every stored ≈330 KB evaluation at every 5-minute step (quadratic slow-down); the query was fixed (same cycles graded in the same order, no decision path touched) and the run restarted with `--force-rerun`. The run is engine-only and deterministic: the restart reproduced the first attempt's progress marks exactly (e.g. NAV $2,072.81, +$42.27 vs hold at cycle 168). Its partial progress lines had been visible in the log; no parameter could change in between (frozen file written before either attempt).

### Attribution

**HOLDOUT, earning agent (engine only)** (`holdout-earn-engine-only`, 2026-06-13 → 2026-09-05):

| Component | USD | bp of start |
|---|---:|---:|
| Swap fees v2:2 | $25.09 | +125 bp |
| Incentives v2:2 (HBAR $36.85, SAUCE $80.78) | $117.63 | +588 bp |
| Native staking (idle HBAR) | $3.415 | +17 bp |
| Transition costs (gas, swap fees, impact) | −$13.85 | −69 bp |
| Price effect (LVR / divergence, SAUCE vs HBAR, reward revaluation, token mix) | −$49.38 | −247 bp |
| **= excess vs hold** | **+$82.91** | **+415 bp** |

Time in range by pool: v2:2 held 23% of the marks, in range 100% of those. Value deployed in positions: 11% of NAV on average (v2:2 11%).

**VALIDATE, frozen combo (check)** (`earn-validate-main-c23`, 2026-11-04 → 2026-12-04):

| Component | USD | bp of start |
|---|---:|---:|
| Native staking (idle HBAR) | $1.024 | +5 bp |
| Transition costs (gas, swap fees, impact) | −$0.12 | −1 bp |
| Price effect (LVR / divergence, SAUCE vs HBAR, reward revaluation, token mix) | +$0.00 | +0 bp |
| **= excess vs hold** | **+$0.90** | **+5 bp** |

Time in range by pool: no position held. Value deployed in positions: 0% of NAV on average (none).

### Incentive dependence

- HOLDOUT (`holdout-earn-engine-only`): incentives $117.63 = 80% of all earnings (fees + incentives + staking). Without them the agent would have ended −$34.72 vs hold (−174 bp) and −$210.66 vs unmanaged (first order: SAUCE compounded into positions is not unwound). For the naive farmer on the same window: incentives $301.18, ex-incentive −$62.82 vs hold.
- VALIDATE (`earn-validate-main-c23`): incentives $0.00 = 0% of all earnings (fees + incentives + staking). Without them the agent would have ended +$0.90 vs hold (+5 bp) and +$280.13 vs unmanaged (first order: SAUCE compounded into positions is not unwound). For the naive farmer on the same window: incentives $130.90, ex-incentive −$14.16 vs hold.
- The incentive rate in force at a decision is assumed to hold over the 24 h horizon (LARI epoch weights are only known at epoch start); realized accrual uses the exact epoch rows.

### Mandate compliance

- HOLDOUT (`holdout-earn-engine-only`): inside the mandate at 90% of the hourly marks (USD band 100%, SAUCE cap 90%); USD share 44%–52%, max SAUCE share 50%; final 47% USD / 0% SAUCE. MANDATE_DRIFT decision-step calls (onset only, 5-point hysteresis): 7.
- VALIDATE (`earn-validate-main-c23`): inside the mandate at 98% of the hourly marks (USD band 98%, SAUCE cap 100%); USD share 50%–61%, max SAUCE share 0%; final 61% USD / 0% SAUCE. MANDATE_DRIFT decision-step calls (onset only, 5-point hysteresis): 0.
- Entries must satisfy the hard mandate (feasibility); the pot's own drift (price moves) is flagged with a 5-point tolerance and raises a decision-step call on onset only, then via the 6 h heartbeat.

### Calibration (earning decisions, engine only)

- `holdout-earn-engine-only`: 2020 decisions graded on the realized 24 h after each cycle. Mean regret $8.20 (median $6.53); realized chosen vs benchmark +$1.16 per decision against +$1.18 for HOLD; realized inside the forecast 5–95% band 72% of 2020 (90% if calibrated).
- Fees realized / forecast: pooled over every evaluated feasible candidate 0.897 ($277156 vs $308995, n = 145,910); chosen candidates 0.843 ($621 vs $736, n = 2,020).
- Incentives realized / forecast: pooled 1.827 ($287467 vs $157352, n = 145,910); chosen 2.005 ($2791 vs $1392, n = 2,020).
- Staking realized / forecast: pooled 1.000 ($1489 vs $1488, n = 145,910).
- Range-exit probability v2:2: Brier 0.172 over 462 chosen targets (0.0–0.2: forecast 16% vs observed 13% (n=234); 0.2–0.4: forecast 29% vs observed 21% (n=136); 0.4–0.6: forecast 49% vs observed 26% (n=61); 0.6–0.8: forecast 68% vs observed 21% (n=24); 0.8–1.0: forecast 90% vs observed 57% (n=7)).

- `earn-validate-main-c23`: 733 decisions graded on the realized 24 h after each cycle. Mean regret $10.50 (median $9.85); realized chosen vs benchmark +$0.04 per decision against +$0.02 for HOLD; realized inside the forecast 5–95% band 65% of 733 (90% if calibrated).
- Fees realized / forecast: pooled over every evaluated feasible candidate 1.030 ($119633 vs $116147, n = 47,458); chosen candidates n/a ($0 vs $0, n = 733).
- Incentives realized / forecast: pooled 1.822 ($99654 vs $54704, n = 47,458); chosen n/a ($0 vs $0, n = 733).
- Staking realized / forecast: pooled 0.985 ($333 vs $338, n = 47,458).

### Losing cases

Worst days of the earning agent (Δ excess vs hold over the UTC day), with every baseline on the same days (`holdout-earn-engine-only`):

| Day | Date | Agent | unmanaged_w5 | pot_untouched | static_p2_w1 | farmer_p2_w1 | static_v156 |
|---:|---|---:|---:|---:|---:|---:|---:|
| 20 | 2026-07-02 | −$37.95 | −$12.67 | −$13.08 | −$12.24 | −$15.39 | −$5.90 |
| 24 | 2026-07-06 | −$4.64 | −$27.01 | −$27.01 | −$0.49 | +$0.92 | +$0.13 |
| 77 | 2026-08-28 | −$4.63 | +$1.45 | +$1.28 | +$0.61 | −$3.76 | +$0.49 |
| 25 | 2026-07-07 | −$4.03 | −$33.99 | −$34.56 | +$2.30 | +$2.40 | +$1.49 |
| 71 | 2026-08-22 | −$3.77 | +$18.54 | +$18.97 | +$2.52 | −$9.51 | +$1.53 |

Worst decisions by counterfactual regret (best candidate in hindsight − chosen, both re-valued on the realized next 24 h vs the decision-time benchmark: holdings with SAUCE as HBAR):

| Decision | Time (UTC) | Action | Chosen | Realized | HOLD | Best in hindsight | Regret | Forecast mean | Forecast pct | Realized fees / incentives / price effect |
|---|---|---|---|---:|---:|---|---:|---:|---:|---|
| `holdout-earn-engine-only:674` | 2026-07-10T21:00:00Z | HOLD | HOLD+SH_HOLD | +$0.05 | +$0.05 | V2_W2_F100+SH_HOLD | $75.66 | +$0.05 | 35% | $0.00 / $0.00 / +$0.00 |
| `holdout-earn-engine-only:672` | 2026-07-10T19:00:00Z | HOLD | HOLD+SH_HOLD | +$0.05 | +$0.05 | V2_W2_F100+SH_HOLD | $75.59 | +$0.05 | 31% | $0.00 / $0.00 / +$0.00 |
| `holdout-earn-engine-only:675` | 2026-07-10T22:00:00Z | HOLD | HOLD+SH_HOLD | +$0.05 | +$0.05 | V2_W2_F100+SH_HOLD | $73.89 | +$0.05 | 29% | $0.00 / $0.00 / +$0.00 |
| `holdout-earn-engine-only:673` | 2026-07-10T20:00:00Z | HOLD | HOLD+SH_HOLD | +$0.05 | +$0.05 | V2_W2_F100+SH_HOLD | $73.30 | +$0.05 | 30% | $0.00 / $0.00 / −$0.00 |
| `holdout-earn-engine-only:661` | 2026-07-10T08:00:00Z | HOLD | HOLD+SH_HOLD | +$0.05 | +$0.05 | V2_W2_F100+SH_HOLD | $72.62 | +$0.05 | 52% | $0.00 / $0.00 / +$0.00 |

### What is pending: the LLM runs

No API key is configured in this environment, so none of the LLM runs was made. Each command prints its call count and cost estimate first, refuses the stub provider and a missing key, and needs `--yes`; the HOLDOUT ones also need `--holdout` and run once per configuration.

| Command | Calls (basis) | Estimate (90% prompt-cache hits) |
|---|---|---|
| `holdout earn --llm --yes --holdout` | 346 (decision-step triggers of the engine-only run holdout-earn-engine-only (same window, same call policy)) | 346 calls ≈ $2.08 on claude-sonnet-5-5; 346 calls ≈ $0.11 on claude-haiku-5-5 |
| `holdout base --llm --yes --holdout` | 2016 (decision-step triggers of the engine-only run holdout-base-engine-only (same window, same call policy)) | 2016 calls ≈ $9.05 on claude-sonnet-5-5; 2016 calls ≈ $0.46 on claude-haiku-5-5 |
| `earn prompt-dev --n 150 --yes` | 150 (sampled decision points of the frozen TUNE run) | 150 calls ≈ $0.89 on claude-sonnet-5-5; 150 calls ≈ $0.05 on claude-haiku-5-5 |
| `earn ab --n 50 --models claude-haiku-5-5,claude-sonnet-5-5 --yes` | 2 × 50 | 50 calls ≈ $0.02 on claude-haiku-5-5; 50 calls ≈ $0.30 on claude-sonnet-5-5 |

What they add: the LLM sees the top candidates and the incentive / mandate context and returns HOLD or a vetted candidate, optionally with adjustments that can only make deploying less attractive (incentive haircut, σ multipliers, crowding, pool exclusion); an EXECUTE must still beat the adjusted HOLD by the buffer. The difference to the engine-only rows above is the value (or cost) of those vetoes and adjustments. The engine-only rows are the reference; the LLM rows will be added to the same tables.

### Open issues found by the earning replay

- **No re-entry after an exit.** On the HOLDOUT the frozen agent left the SAUCE family (HOLD+SH_EXIT) on 2026-07-02 and stayed out for the remaining 77% of the window, while the naive farmer kept collecting pool-2 LARI. On TUNE the same configuration exited on 2026-09-28 and never re-entered; on VALIDATE it never entered. With λ = 0.5 and a 50% incentive haircut, a fresh pool-2 entry has to beat HOLD by the $2 buffer after entry costs and the CVaR penalty of the SAUCE-vs-HBAR risk; in these windows that did not happen again after an exit. A re-entry rule (or a lower buffer for re-entering a pool the pot just left) is a design question for the next development window.
- **The SAUCE cap is breached by price moves, not by entries.** A pool-2 band worth 50% of NAV holds ≈25% SAUCE when centred (the cap) and up to ≈50% when SAUCE falls through it (max 50% on the HOLDOUT, 90% of marks compliant). The hysteresis keeps that from calling the LLM every hour, but a mandate that should hold under drift needs the deploy size (or the band) to respect cap ÷ max SAUCE fraction of the position.
- **Forecast bands are too narrow:** realized outcomes fell inside the forecast 5–95% band 72% of the time on the HOLDOUT (90% if calibrated); pool-2 exit probabilities above 40% were overstated (see Calibration).
- **The incentive haircut is a risk knob, not a calibration fix.** Over every TUNE grid run, realized / forecast incentives (pooled over all evaluated candidates) were 0.90 at haircut 0, 1.20 at haircut 0.25, 1.81 at haircut 0.5: the raw LARI model is ≈10% optimistic, and the frozen 50% haircut makes the engine forecast about half of what pool 2 actually paid. It won on TUNE because it deploys less (lower daily CVaR), not because it is accurate.
- **The objective ranks the strategy that paid most low.** The naive farmer (re-centre pool-2 ±1% whenever out of range) ended +$85.87 vs hold on TUNE against +$6.27 for the TUNE-best, and it was also ahead of the frozen agent on VALIDATE and the HOLDOUT. Only 3 grid combo(s) ended above it on TUNE (#0: +$14.37, daily CVaR5 −$60.34; #1: +$48.05, daily CVaR5 −$66.78; #3: +$8.02, daily CVaR5 −$65.30), all with much larger daily losses. The base objective (mean − 0.5 · CVaR5 of daily excess vs hold) puts the low-deployment combos first. Whether to tune for excess vs hold, vs the farmer, or with a different risk weight is an owner decision for the next development window — it cannot be revisited on the HOLDOUT.
- The cache grows by ≈3 GB with these runs (earning evaluations ≈330 KB per cycle; TUNE / VALIDATE evaluations compacted after grading, the HOLDOUT kept complete for byte-identical verify).

### Caveats (earning mode)

- One 84-day HOLDOUT is one market path; a few large SAUCE/HBAR and HBAR/USD moves dominate any result. Treat it as evidence about behaviour, not as an expected return.
- Our pot is a price taker: its liquidity is added to the measured active liquidity for its fee and LARI share, but its effect on other LPs, on the price path and on the LARI distribution is not modeled. Farm gas is an assumption until measured; staking APR before the first measured payout period is the documented constant (flagged in the notes).
- Costs: testnet-measured gas valued at the pool price, pool swap fees, profile-based impact for pool-2 swaps (CLMM swap maths), linear impact for pool 9.

### Reproduce (earning mode)

```
npx tsx scripts/replay.ts earn tune                      # grid on TUNE → data/replay/tune-earn.json
npx tsx scripts/replay.ts earn validate                  # top-3 check on VALIDATE, then freeze → config/frozen-earn-params.json
npx tsx scripts/replay.ts earn baselines --window tune   # (and validate; holdout needs --holdout)
npx tsx scripts/replay.ts holdout base --holdout         # frozen base params on the HOLDOUT (once)
npx tsx scripts/replay.ts holdout earn --holdout         # frozen earning params on the HOLDOUT (once)
npx tsx scripts/replay.ts report holdout-earn-engine-only
npx tsx scripts/replay.ts holdout earn --llm --yes --holdout   # needs ANTHROPIC_API_KEY; prints the estimate first
```
