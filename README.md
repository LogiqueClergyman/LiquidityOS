# LiquidityOS

An autonomous, accountable liquidity manager for SaucerSwap on Hedera.
ETHGlobal Agentic Markets, Hedera track "Smartest DeFi Agent".

**An LLM agent that investigates with its own tools, refuses risk above a hard budget, acts only when an option
clearly beats holding, and leaves a public, re-checkable receipt for every decision.**

**Live web app for judges: https://logiqueclergyman.github.io/LiquidityOS/**

- **Overview**: held-out results per model (engine alone, NVIDIA Nemotron 3.5 Super, Gemini 4 Hydrogen) against hold,
  the naive farmer and a passive LP, each worst week against the 3% risk budget, cost per week.
- **Run explorer**: every session on the timeline. Click one to see what the LLM chose, what the engine would have
  picked, its justification, the tools it used, and the realized value of the choice 1 day and 7 days later.
- **Compare models**: the same window and pot for every decider, with consistency across repeated passes.
- **Live**: the agent running now on mainnet data with Hedera testnet execution and HCS receipts.

The app is static and draws every chart in the browser from exported JSON (`app/data/`, contract in
`src/export/contract.ts`). Refresh the data with `npx tsx scripts/export-data.ts` and publish with
`scripts/deploy-pages.sh`. Served by the local API (`npm run api`, then http://127.0.0.1:8787/), the same app also
shows live stats and the owner config (`GET/PUT /api/agent-config`, control token, server-side hard limits).

### Results at a glance (REPLAY, USD excess vs holding the initial tokens; $2,000 pot)

| Window | Engine only | Nemotron 3.5 Super | Gemini 4 Hydrogen | Claude Sonnet 5.5 | Claude Opus 5.5 | Naive farmer | Passive LP |
|---|---|---|---|---|---|---|---|
| **HOLDOUT-2, 13 weeks continuous** (held out) | +114.16 | (not run) | **+203.08** | **+201.78** | (not run) | +374.58 | +129.98 |
| Held-out week A | +35.84 | +31.98 | +37.01 / +35.84 | +35.84 | +34.05 / +33.80 | +33.50 | +24.18 |
| Held-out week B | +32.60 | +32.60 | +22.26 / +32.60 | +32.60 | +32.60 / +22.52 | +30.47 | +28.98 |
| Development week (a losing week) | −101.55 | −92.58 | −96.34 | −98.20 | **−22.62 / −8.81** | +28.14 | −107.90 |

- Over 13 held-out weeks, both Gemini 4 Hydrogen and Claude Sonnet 5.5 beat the engine alone by about $88 and the
  passive LP by about $72. Both kept the worst rolling week under 1% against the 3% budget. LLM cost for the run:
  $5.52 (Gemini, Flex tier) and $6.10 (Sonnet).
- In the losing development week, Claude Opus 5.5 lost $9 to $23 in two separate passes. Every other decider lost
  $92 to $102. Opus went for a wide USDC/HBAR position and rebalanced its idle funds instead of concentrating in the
  incentive pool.
- The naive farmer, which re-centres in the LARI incentive pool, earned more in these windows. LARI emissions were
  high and SAUCE/HBAR did not crash. The agent's risk budget and mandate refuse that concentration by design.
- One week is one observation: repeated passes of the same frozen configuration differ (week B: +22 vs +33). Full
  tables, attribution and process metrics are in `AGENT_RESULTS.md` and in the web app.

> **Labels used everywhere (README, dashboard, logs):**
> **LIVE TESTNET** = real Hedera testnet transactions; their values are economically meaningless.
> **MAINNET SHADOW (PAPER)** = the $2,000 paper book, valued in USD on live mainnet data.
> **REPLAY** = the same agent loop run on 90 days of mainnet history.
> Paper and replay PnL are never profit.

One autonomous agent manages a **$2,000 paper HBAR/USDC liquidity book** against live data from mainnet
**SaucerSwap V2 pool 9**, and mirrors each executed decision as **real Hedera testnet transactions** on the
SaucerSwap testnet pools (mirror mode, D2). Every hour (and early, when the book leaves its range) a
**deterministic, seeded Monte Carlo engine** scores about 15 candidates (hold, idle reserve, V1 full range,
V2 ranges of several widths, range orders). A **Claude decision step** may pick only from the vetted set or
veto, a **hard policy gate** checks the action, and a **2-of-2 custody split** means larger moves need a human
co-signature. Every cycle, including HOLD and rejections, publishes a **receipt to HCS** that anyone can
recompute with **`verify`**. Every decision is **graded** 24 h later against what actually happened, and the
whole loop was run as a **90-day walk-forward replay** with separate tuning and out-of-sample test windows.

| | |
|---|---|
| Decides about | $2,000 paper book on mainnet SaucerSwap V2 pool 9 (`0.0.3964804`, 0.15% fee, LPs receive 75%): MAINNET SHADOW (PAPER) |
| Executes on | Hedera testnet SaucerSwap V2 pool `0.0.9283328` and V1 pair `0.0.2661044`, from a capped hot account: LIVE TESTNET |
| Engine | `engine-1.1.0`, filtered historical simulation, 2,000 paths × 24 h, seeded, reproducible |
| Decision step | Base mode: structured JSON, vetted candidates only. **Agent mode** (below): an LLM tool session decides (Nemotron 3.5 Super for development, Claude for the final runs) |
| Guardrails | policy gate, network-enforced custody split with human co-sign, execution safety |
| Audit | HCS topic [`0.0.11735401`](https://hashscan.io/testnet/topic/0.0.11735401): one receipt per cycle, one grade per matured decision; `npm run verify -- <seq>` |
| Proof | 90-day walk-forward replay vs 6 baselines: [REPLAY_RESULTS.md](REPLAY_RESULTS.md) and the dashboard |

### Agent mode (earn-1.1.0): the LLM decides, code checks

The newest mode (`src/worker.ts --agent`) makes an **LLM the decision-maker** for one $2,000 paper pot across four
mainnet SaucerSwap pools (V2 9 USDC/HBAR, V1 160 USDC/HBAR, V2 2 SAUCE/HBAR with LARI incentives, V1 156 SAUCE/HBAR
farm), mirrored on their four testnet twins.

- **Session, not a single prompt** (`src/agentic/session/`): on a trigger (hourly heartbeat, large move, out of
  range, mandate drift, engine switch, rule expiry, epoch change) the model gets a compact anonymized briefing
  (aliases only: TOKEN_A/B/C, POOL_1..4, no dates or price levels), may make **up to 8 investigation calls** (12
  tools: `evaluate_target`, `simulate_policy`, `quick_check`, `vol_forecasts`, `capacity`, `inspect_pool`,
  `backtest_rule`, memory tools, …) and must finish with **`submit_decision`**: HOLD, or PROPOSE a target
  allocation plus an optional **standing rule** (re-centre / static, stop-loss, incentive exits, ≤ 72 h) that code
  then runs on a 5-minute grid between sessions.
- **The engine is the calculator, not the boss**: `earn-1.1.0` (7-day seeded path simulation, CVaR worst week,
  stress scenarios, costs) answers the tools and offers its own preferred option; the model may deviate.
- **Hard limits only** (`src/earn/policy/validate.ts`): mandate (USD share 50% ± 10%, SAUCE ≤ 25% worst case),
  weekly risk budget by appetite (Balanced: worst week ≤ 3% NAV, stress ≤ 6%), policy gate, citation rule (every
  number in the justification must appear in a cited tool result). One retry, then HOLD. Above the autonomy cap
  the action needs the owner's co-sign (manual) or is co-signed by the worker (`OWNER_SIGNING=auto`, testnet).
- **Verifiable**: each session's transcript is hash-chained; the v2 HCS receipt carries the transcript hash, tool
  Merkle root, prompt version and memory head; `npm run verify -- <seq>` re-runs validation and replays the session
  loop offline from the recorded responses.
- **Providers**: any OpenAI-compatible endpoint or Anthropic. Development runs use **NVIDIA Nemotron 3.5 Super**
  (`nvidia/nemotron-3.5-super-vl-120b-a12b`, build.nvidia.com trial credits, reported as $0); the final runs use
  Claude. Results, including the engine-only decider on the same weeks: **[AGENT_RESULTS.md](AGENT_RESULTS.md)**.

---

## 1. Why: LVR vs fees

A concentrated-liquidity position earns swap fees, but arbitrageurs trade against it every time the price
moves (loss-versus-rebalancing, LVR). On mainnet pool 9, over the 30 days before 2026-12-04, a ±5% position
that stayed in range earned about **43.8 bp/day of fees against about 68.1 bp/day of LVR**: fees covered only
**about 0.64 of LVR** and beat it on 7 of 29 days (measured during research, PRD §5).

In that regime a passive LP loses money in expectation, so the useful job of an agent is mostly to protect
capital. LiquidityOS often **holds, widens or exits to idle tokens**, and it **deploys only when the expected
excess return over holding, after every cost and a tail-risk penalty, beats a switching buffer**. It never
trades to look busy. SaucerSwap auto pools follow fixed rules, and existing Hedera Agent Kit plugins expose
swaps and V1 liquidity but no V2 position management and no decision-making.

## 2. Architecture

### Mirror mode (D2)

- **The book** is a paper position on mainnet V2 pool 9. Every decision is made about the book, using live
  mainnet data (pool state, 5-minute candles, every Swap event, the pool's liquidity profile) and the
  Chainlink HBAR/USD feed on Hedera testnet.
- **The rail** is a real position on the testnet pools. It copies only the *shape* of each executed book
  decision: the same percentage range around the testnet price, the same deploy fraction and token split.
- **Testnet state is never a decision input.** Testnet prices are driven by other teams' bots (about 20% daily
  moves, V1 and V2 about 26% apart on 2026-12-04; testnet HBAR traded about 45× the mainnet price on
  2026-12-05). Drift is shown, never acted on.
- Every rail transaction belongs to exactly one book decision, and **the book switches only when the rail
  execution succeeds**. A policy rejection, failure or pending co-sign leaves the book unchanged.

### Components

```
 READ-ONLY SIGNALS                                  EXECUTION AND AUDIT (Hedera testnet)
 +-------------------------------------+            +-------------------------------------------+
 | mainnet SaucerSwap V2 pool 9        |            | SaucerSwap V2 pool 0.0.9283328            |
 | mainnet SaucerSwap V1 pool 160      |            | SaucerSwap V1 pair 0.0.2661044            |
 | Chainlink HBAR/USD (Hedera testnet) |            | hot 0.0.11735398 (agent key, capped)      |
 +------------------+------------------+            | treasury 0.0.11735399 (2-of-2 key)        |
                    |                               | HCS topic 0.0.11735401 (receipts, grades) |
                    v                               +---------------------+---------------------+
      +-----------------------------+                                     ^
      | DataSource                  |                                     |  txs, receipts, grades
      | live | historical (replay)  |                                     |
      +--------------+--------------+                                     |
                     v                                                    |
 +-- AgentLoop (src/core/loop.ts) ----------------------------------------+--------------------+
 | 1 snapshot  paper book advanced on real pool-9 swaps; market(t); snapshot hash; seed        |
 | 2 engine    candidates x 2,000 seeded paths -> scores, best, buffer (no LLM)                |
 | 3 triggers  switch | out of range | anomaly | hourly heartbeat                              |
 | 4 decide    LLM (or stub) returns HOLD or one vetted candidate -> validated                 |
 | 5 gate      pre-decision checks + action checks (caps, allowlist, minOut, slippage)         |
 | 6 execute   mirror plan via Agent Kit plugin tools, persisted intents -> testnet txs        |
 | 7 ledger    book switches only if the rail executed; mark NAV, hold, unmanaged              |
 | 8 receipt   canonical JSON <= 1,000 bytes, every cycle            -> HCS                    |
 | 9 grade     after 24 h: regret, forecast percentile               -> HCS                    |
 +--------------------------------------------+------------------------------------------------+
                                              v
              SQLite data/liquidityos.db -> read-only API + dashboard (src/api, web/)
              npm run verify -- <seq>  <- HCS receipt + stored snapshot/prompt/output + mirror node
```

**Cycle flow:** snapshot → engine → triggers → decision step → policy gate → mirror execution → ledger →
HCS receipt → grading. Cycles run hourly on a fixed grid; a cheap 5-minute check starts an early cycle when the
book leaves its range or an anomaly appears. The gate runs in two parts: pre-decision checks (data freshness,
oracle, pause, cooldown, gas) before the decision step, and action checks on the concrete testnet plan.

**One valuation core, three uses.** The same pure functions (position value, per-swap fee accrual with
ℓ/(L+ℓ) and the LP share, transition cost) value:

1. simulated future paths (Monte Carlo) to decide;
2. the realized live path, to keep the paper book's ledger and grade live decisions;
3. historical paths, for the replay and for grading replayed decisions.

**One loop, two data sources.** The live worker and the replay run the same `AgentLoop` behind one
`DataSource` interface. `HistoricalDataSource` keeps a replay clock and throws on any read after it, so
replay decisions only see data that existed at the time.

## 3. How a decision is made

**Candidates** (about 15 per cycle, `src/engine/candidates.ts`), each a target state of the whole book with
transition costs already deducted:

| Candidate | Meaning |
|---|---|
| `HOLD` | keep the current state |
| `RESERVE` | exit all positions, collect fees, hold idle HBAR + USDC (only offered when a position exists) |
| `V1_FULL_F50`, `V1_FULL_F100` | V1 full-range LP with 50% or 100% of deployable NAV |
| `V2_W{w}_F50`, `V2_W{w}_F100` | V2 range ±w% centered on the price; widths are engine parameters (frozen in `config/frozen-params.json`) |
| `V2_RO_SELL_F*`, `V2_RO_BUY_F*` | single-sided range orders above or below the price, to rebalance inventory instead of swapping |

**Inputs.** 24 h volatility from a blend of 5-minute EWMA (with a variance-ratio correction) and 30-day hourly
volatility; volume bootstrapped from the last 7 days of 5-minute candles; fee share = in range × volume × 0.15%
× 0.75 LP share × ℓ/(L_active + ℓ), with the pool's liquidity as a function of distance from the price;
costs = gas and HTS fees measured on our testnet transactions (valued at the Chainlink HBAR/USD price), the V2
mint fee, the pool-9 swap fee and a price-impact model; oracle divergence and staleness.

**Simulation.** Filtered historical simulation: the last 7 days of 5-minute (return, volume) pairs, demeaned,
rescaled to the target volatility, drawn in circular blocks of 12 steps. **2,000 paths, 24 h horizon, 5-minute
steps.** One path set is shared by all candidates (common random numbers). The seed is
`sha256(engineVersion | snapshotHash)` fed into xoshiro128**, so the same snapshot reproduces bit-identical
scores.

**Objective.** For each candidate, relative PnL = end value + fees − costs − value of **holding the current
inventory**:

```
score    = mean(relative PnL) − λ · max(0, −CVaR5(relative PnL))
switch   only if best.score − HOLD.score > buffer,   buffer = max(floor, 3 × Monte Carlo noise)
cooldown 900 s between actions (policy gate)
```

**Triggers.** The decision step runs only when the engine recommends a switch, the book's V2 position is out of
range, an anomaly is flagged, or the hourly heartbeat is due. Otherwise the engine's HOLD stands.

**Decision step** (`src/agent/`).

- The model sees a compact payload: market and book summary, at most 8 candidates (HOLD and the engine's best
  always included) with scores, costs and assumptions, policy limits and recent decisions. Never keys or
  secrets; external text is treated as untrusted.
- It returns structured JSON: `{action: HOLD | EXECUTE, candidateId, justification, riskNotes, anomalyFlags,
  citedFigures}`.
- Validation in code: schema; the id must exist; HOLD ⇔ the HOLD id; an EXECUTE must be a candidate the model
  was shown, feasible, within Monte Carlo noise of the engine's best, beat HOLD by more than the buffer, and the
  model must not have raised a blocking anomaly flag itself. The LLM can veto or choose among near-equal
  candidates; it **cannot force a trade the engine does not support**.
- Any failure (provider error, refusal, timeout, invalid output) or an exhausted daily budget
  (`LLM_DAILY_BUDGET_USD`, worst case reserved before each call, settled after) → **HOLD**.
- Swappable provider via `LLM_PROVIDER`: `anthropic` (native structured output), `openai-compatible`, or `stub`
  (engine-following, not an LLM: it executes exactly the engine's recommendation; the worker prints a banner
  when it is in use).

## 4. Guardrails (three layers)

**Layer 1: policy gate** (off-chain, deterministic; defaults in `src/policy/config.ts`, USD in book terms):

| Limit | Default |
|---|---|
| Per-action notional cap | $600 |
| Daily turnover cap | $3,000 |
| Max slippage (sets every minimum output) | 100 bps |
| Minimum HBAR gas reserve in the hot account | 20 HBAR |
| Max snapshot age / max mirror-node lag | 180 s (agent mode: 600 s, its 30-day four-pool snapshot takes minutes to build) / 15 s |
| Max oracle divergence (pool vs Chainlink) / max oracle age | 200 bps / 3,600 s |
| Cooldown between actions | 900 s |
| Hot-account working-capital cap | 150 HBAR |
| Scheduled top-up expiry | 6 h |
| Contract allowlist | 8 SaucerSwap testnet contracts; the WHBAR contract `0.0.15057` is forbidden by schema and in the gate |

A failed check means HOLD; the receipt still records `REJECT:<codes>`. Rail notional is valued at real-world
prices (HBAR at the Chainlink price, USDC at $1), not at the distorted testnet price. Open, unreconciled actions
and the emergency pause (`POST /api/control/pause`) also block new actions.

**Layer 2: custody split** (enforced by the network).

- `hot` holds capped working capital and is the only account the agent process can sign for.
- `treasury` has a 2-of-2 threshold key {agent, owner}. In the default **manual** owner-signing mode the agent
  process never holds the owner key.
- When an action would leave the hot account below its reserve (or, in agent mode, exceeds the autonomy cap),
  the agent creates a scheduled treasury → hot transfer with a 6 h expiry and the book does not switch. It
  executes only after the human runs `npm run cosign -- <scheduleId>`, which decodes the on-chain schedule body
  and refuses anything other than a plain HBAR transfer from treasury to hot (`--max-hbar` caps the amount).
- **Owner-signing mode** (`OWNER_SIGNING=manual|auto` in `.env`, worker flag `--owner-signing`;
  `src/config/owner-signing.ts`). `auto` is **testnet-only** (refused on any other network): the worker reads
  `.env.owner` (checked against `OWNER_PUBLIC_KEY`) and signs the ScheduleCreate itself, so the transfer executes
  at creation and the action proceeds in the same cycle. Because the 2-of-2 key then no longer separates agent
  and owner, every such action is labelled **`COSIGN:AUTO`** in its HCS receipt, rail record and run parameters,
  `verify` checks the label against the run's mode, and the dashboard shows a banner. The live testnet agent runs
  in `auto` so it can act unattended; switch to `manual` before anything beyond testnet.

**Layer 3: execution safety** (`src/exec/`, `src/venues/`, `src/adapters/agentkit/`).

- Every live testnet write is a typed tool of the custom Hedera Agent Kit v4 plugin `liquidityos-saucerswap`
  (`saucerswap_v2_mint`, `saucerswap_v2_exit`, `saucerswap_v2_burn`, `saucerswap_v2_swap_exact_in`,
  `saucerswap_v1_add_liquidity`, `saucerswap_v1_remove_liquidity`, `saucerswap_v1_swap_exact_in`,
  `hts_token_allowance`). A pre-submission policy hook re-checks each transaction (allowlist, never
  `0.0.15057`, minOut > 0, slippage cap, recipient, pause) and a block returns `ERROR` with nothing submitted;
  a recording hook never throws after submission.
- Fresh pool read and a fresh QuoterV2 quote right before each swap; `minOut = quote × (1 − slippage)`.
- V2 exits use minimums of 99% of a mirror-node simulation of the exact multicall; no swap or decrease is
  submitted with a zero minimum.
- Allowances are sized to the action; there are no unbounded approvals, and each approval's HTS fee is counted
  in costs.
- The WHBAR contract `0.0.15057` is never called or approved; the worker aborts at startup if the hot account
  has any WHBAR allowance.
- Persisted intents: proposed → submitting (transaction id and signed bytes stored first) → pending →
  confirmed or failed → reconciled. Unknown outcomes are never blindly retried; on restart every open action is
  reconciled from the mirror node before anything new is submitted.

## 5. Accountability

### HCS receipt (every cycle)

Canonical JSON (sorted keys), at most 1,000 bytes so it is one HCS chunk, submitted with the agent key (the
topic's submit key). Published for HOLD and rejections too.

| Field | Content |
|---|---|
| `v`, `ts`, `cycle` | receipt version, decision time (unix s), cycle number |
| `snapshotHash`, `engineVersion`, `seed` | hash of the full engine input; engine version; `sha256(engineVersion \| snapshotHash)` |
| `candidateSetHash` | hash of the candidate set the engine evaluated |
| `chosen`, `scoreChosen`, `scoreHold` | chosen candidate and the two scores |
| `policy` | `PASS` or `REJECT:<codes>` |
| `txIds` | testnet transactions executed for this decision |
| `model`, `promptHash`, `outputHash` | provider/model; sha256 of the stored prompt and of the raw model output |
| `bookNavUsd` | paper book NAV after the cycle |
| `decisionHash` | sha256 of the canonical JSON without this field |

The API stores and serves the full snapshot, prompt and model output (`/api/decisions/:id`,
`/api/decisions/:id/snapshot`).

### `npm run verify -- <seq>`

Reads receipt `<seq>` from the mirror node and recomputes it. Needs no secrets; exit code 1 on any FAIL.

| Check | What is recomputed |
|---|---|
| receipt | `decisionHash` valid, canonical JSON, single chunk, payer = hot account, matches the stored cycle |
| snapshot | hash of the stored snapshot = `snapshotHash` |
| seed | `sha256(engineVersion \| snapshotHash)` = `seed` |
| engine | the engine is re-run: every candidate score identical, same best, recommendation and buffer, `scoreChosen` / `scoreHold`, `candidateSetHash` |
| vetted set | the choice is HOLD, or a feasible candidate that beats HOLD by more than the buffer and was shown to the model |
| policy | the gate is recomputed from its stored inputs and matches `policy` |
| hashes | `promptHash` and `outputHash` match the stored prompt and output |
| transactions | every `txIds` entry is on the mirror node with the recorded result |

It does **not** re-run the LLM (the API has no sampling controls); it checks that the stored prompt and output
are the ones that were hashed. Replay cycles have no HCS receipt: `npm run verify -- --cycle <cycleId>`.

### Decision grading

A good decision can have a bad outcome, so decisions are judged by quality, not only by result. At decision
time the engine stores each candidate's forecast (mean, CVaR, 21 quantiles, P(leave range), expected fees).
After the 24 h horizon (`src/grading/grade.ts`):

- **Counterfactual regret:** every candidate is re-valued on the *same realized* mainnet path with the same fee
  and cost rules; the chosen result is compared with HOLD, the unmanaged start and the best in hindsight.
- **Forecast percentile:** where the realized outcome fell inside the chosen candidate's forecast distribution.
- **Calibration over many decisions:** share of outcomes inside the 5–95% band (≈90% if calibrated), mean
  percentile (≈50%), P(leave range) bins and Brier score, realized vs forecast fees.

Live grades are published to HCS as compact messages (`type: "grade"`) whose `ref` is the **sequence number of
the graded decision's receipt**, with regret, chosen and hold results, best-in-hindsight id, forecast percentile
and range-exit outcome. The dashboard shows each grade next to its decision.

## 6. Replay

The live loop run on 90 days of mainnet history (2026-09-05 → 2026-12-04; pool-9 and pool-160 5-minute candles
and every pool-9 Swap event, cached in SQLite). Hourly cycles, 5-minute out-of-range checks, 24 h grading horizon.
REPLAY, paper, $2,000.

| Window | Days | What runs |
|---|---|---|
| Warm-up | 1–7 | nothing is decided (the engine needs 7 days of 5-minute returns) |
| TUNE | 8–60 | engine-only grid search (λ × buffer floor × width sets); objective = mean daily excess vs hold − 0.5 · daily CVaR5 shortfall; parameters frozen to `config/frozen-params.json` |
| TEST | 61–90 | frozen parameters, out of sample: an engine-only run, and the full agent with the LLM (`test --llm`, anonymized prompts with no dates or asset names, outputs stored verbatim; pending an API key) |

**Baselines** on the same price path: hold the initial tokens; the unmanaged ±5% start (D1); static V2 ±5% and
±10%; static V1 full range; naive "re-center ±5% whenever out of range". Metrics: excess vs hold and vs
unmanaged, fees, costs, IL, switches, turnover, time in range, drawdown, daily CVaR, losing days and the worst
decisions by regret.

**Results:** [REPLAY_RESULTS.md](REPLAY_RESULTS.md) (regenerated by `npm run replay -- test`) and the dashboard's
"Replay & calibration" panel. This README does not copy the numbers; read them there, including the losing
cases.

**The grading loop caught a model bug.** On the engine-1.0.0 replay, decision grades showed chosen positions
realizing only 0.37–0.39× their forecast fees; the causes (a liquidity profile fixed in price that showed
transient thin spots, bootstrapped volumes not rescaled after volatility spikes, and a calibration scan using an
always-in-range position) were fixed in `engine-1.1.0`, after which realized/forecast fees on the same positions
are ≈0.99 (commit `c1dce85`). Because parameters tuned with the old fee model are not valid for the new one,
TUNE and TEST are re-run on `engine-1.1.0`; the worker refuses frozen parameters made for another engine version.

## 7. Evidence

All ids below are real; nothing is fabricated. Full step-by-step results: [INTEGRATION_STATUS.md](INTEGRATION_STATUS.md).
Raw on-chain evidence rows: `data/evidence.jsonl`.

### Accounts and topic (`config/testnet.accounts.json`)

| Role | Id | Notes |
|---|---|---|
| Hot (agent) | [0.0.11735398](https://hashscan.io/testnet/account/0.0.11735398) | ECDSA, EVM `0x8595111b92f7a92498ac3788e6fcfda3f4bd8158`, capped working capital |
| Treasury | [0.0.11735399](https://hashscan.io/testnet/account/0.0.11735399) | 2-of-2 threshold key {agent, owner} |
| Owner (human co-signer) | `0.0.11725477` | Portal account; its key stays in `.env.owner` |
| Decision receipts topic | [0.0.11735401](https://hashscan.io/testnet/topic/0.0.11735401) | submit key = agent, admin key = owner |

### D1 managed-position setup (human, not an agent decision), 2026-12-05

A labeled human script (`scripts/setup-position.ts`) gave the rail a realistic starting LP state: a ±5% V2
position centered on the testnet price (≈ 1.9694 USDC/HBAR before the swap).

| Step | Gas used | Fee (HBAR) | Transaction |
|---|---:|---:|---|
| USDC allowance → V2 SwapRouter `0.0.1414040` (73.1111 USDC) | — | 1.1345 | [0.0.11735398@1796435742.240183816](https://hashscan.io/testnet/transaction/0.0.11735398-1796435742-240183816) |
| V2 swap 73.1111 USDC → HBAR (quote 36.8679 HBAR, minOut 36.4992) | 945,329 | 1.8245 | [0.0.11735398@1796435742.874515890](https://hashscan.io/testnet/transaction/0.0.11735398-1796435742-874515890) |
| USDC allowance → position manager `0.0.1308184` (300.539106 USDC) | — | 1.1345 | [0.0.11735398@1796435752.225315409](https://hashscan.io/testnet/transaction/0.0.11735398-1796435752-225315409) |
| V2 mint: NFT serial **#523**, ticks **[38760, 39840]**, 300.539106 USDC + 103.8714 HBAR | 795,276 | 1.5349 | [0.0.11735398@1796435755.782291620](https://hashscan.io/testnet/transaction/0.0.11735398-1796435755-782291620) |

Result: the hot account holds V2 LP NFT #523 (range ≈ 1.8615–2.0738 USDC/HBAR) and about 59.14 HBAR and 0 USDC
idle. From here the agent manages it.

### Integration smoke tests, 2026-12-04 (all PASS)

13 on-chain transactions from the hot account, all SUCCESS, which also supplied the measured gas and fees used in
the cost model. Highlights:

| What | Evidence |
|---|---|
| First single-sided V2 range order mint (2 HBAR below the price) | [tx](https://hashscan.io/testnet/transaction/0.0.11735398-1796421387-053986241) |
| V2 exit: decrease + two collects + unwrap, mins = 99% of simulation | [tx](https://hashscan.io/testnet/transaction/0.0.11735398-1796421394-827730898) |
| V2 two-sided ±10% mint | [tx](https://hashscan.io/testnet/transaction/0.0.11735398-1796421425-861931055) |
| V1 `addLiquidityETH` / `removeLiquidityETH` | [add](https://hashscan.io/testnet/transaction/0.0.11735398-1796421451-576129959), [remove](https://hashscan.io/testnet/transaction/0.0.11735398-1796421462-603754741) |
| HCS receipt published by the agent key and read back (seq 2) | [topic 0.0.11735401](https://hashscan.io/testnet/topic/0.0.11735401) |
| Scheduled treasury → hot transfer proposed by the agent | [schedule 0.0.11735969](https://hashscan.io/testnet/schedule/0.0.11735969) |
| Owner co-sign (`ScheduleSign`) → schedule executed | [tx](https://hashscan.io/testnet/transaction/0.0.11725477-1796424183-361162390) |

### Live agent decisions

The live run's receipts, grades and testnet transactions are listed on the dashboard ("Decision timeline",
"On-chain evidence") and in `data/evidence.jsonl`.

**First autonomous decision, run `live-1796438286`, cycle 1 (2026-12-05 02:38 UTC).** Engine-only decision step
(stub; no LLM key yet). Mainnet pool-9 S = $0.04339, Chainlink $0.04330 (20.8 bps apart), σ24h 7.70% (low
confidence). The paper book started in the D1 ±5% shape; the engine scored HOLD at −$27.58 (mean relative PnL
over 24 h, CVaR5 −$167.54, 74% chance of leaving the range) against RESERVE at −$0.08 (its exit cost), a $27.51
edge over a $3.22 buffer, so it switched to RESERVE. The policy gate passed (notional $305.31 at oracle prices)
and the testnet rail copied the decision through the Agent Kit plugin tools:

| Step | HBAR fee | Transaction |
|---|---:|---|
| `saucerswap_v2_exit` (NFT #523: decrease + collect + unwrap) | 1.9346 | [0.0.11735398@1796438287.925899827](https://hashscan.io/testnet/transaction/0.0.11735398-1796438287-925899827) |
| `saucerswap_v2_burn` | 0.1401 | [0.0.11735398@1796438294.467518902](https://hashscan.io/testnet/transaction/0.0.11735398-1796438294-467518902) |
| `hts_token_allowance` (USDC → SwapRouter, sized to the swap) | 1.1570 | [0.0.11735398@1796438302.585399240](https://hashscan.io/testnet/transaction/0.0.11735398-1796438302-585399240) |
| `saucerswap_v2_swap_exact_in` (2.89 USDC → HBAR, to the book's 48.8% HBAR share) | 1.7943 | [0.0.11735398@1796438311.314565489](https://hashscan.io/testnet/transaction/0.0.11735398-1796438311-314565489) |

HCS receipt: topic `0.0.11735401`, sequence 3 (tx `0.0.11735398@1796438316.490508601`).
`npm run verify -- 3` → **PASS, 25 checks** (receipt hash and author, snapshot hash, seed, all 16 candidate
scores re-computed byte-identical, vetted choice, policy recomputed, prompt/output hashes, all 4 transactions
SUCCESS on the mirror node; the LLM call is not re-run).

**First LLM agent-mode decision with automatic owner co-sign, run `live-agent-agent-1796512738`, cycle 1
(2026-12-05 23:25 UTC).** Nemotron 3.5 Super evaluated the engine's preferred option (`t1`: worst week 1.70% ≤ 3%,
stress ≤ 6%, mandate ok) and proposed pool 2 ±0.6% at 10% of NAV with a re-centre rule. The first switch moves
$2,298.82 of the pot (above the $600 autonomy cap), so it needed the owner; in `OWNER_SIGNING=auto` the worker
signed the approval schedule itself and executed in the same cycle:

| Step | Transaction |
|---|---|
| Approval schedule `0.0.11753418` (treasury → hot, 1 HBAR), agent + owner signatures → executed at creation | [0.0.11735398@1796513100.857395802](https://hashscan.io/testnet/transaction/0.0.11735398-1796513100-857395802) |
| `saucerswap_v2_swap_exact_in` USDC → HBAR | [0.0.11735398@1796513107.850786572](https://hashscan.io/testnet/transaction/0.0.11735398-1796513107-850786572) |
| `saucerswap_v2_swap_exact_in` SAUCE → HBAR | [0.0.11735398@1796513119.705111746](https://hashscan.io/testnet/transaction/0.0.11735398-1796513119-705111746) |
| `saucerswap_v2_mint` pool-2 twin | [0.0.11735398@1796513127.717634720](https://hashscan.io/testnet/transaction/0.0.11735398-1796513127-717634720) |

HCS receipt v2, sequence 25, policy **`COSIGN:AUTO`**. `npm run verify -- 25` at the commit that produced it
(`904df8e`, prompt `33a4337c`) → **PASS, 28 checks**: transcript chain, tool Merkle root, prompt version, the
session loop replayed offline from the recorded model responses, validation re-run, engine policy re-run,
memory chain, the gate recomputed as `COSIGN:AUTO`, and all 4 transactions SUCCESS on the mirror node.

## 8. Setup and run

**Requirements:** Node 24.23.0 (pinned in `.node-version`; the Hedera Agent Kit dependency needs ≥ 24.22.1),
npm. Scripts run TypeScript directly with `tsx` (the Uniswap SDK fails under plain Node ESM).

```bash
npm install                    # .npmrc sets legacy-peer-deps=true (Uniswap v3 SDK peer deps)
cp .env.example .env           # agent runtime config; ids and the agent key are filled by setup:accounts
```

**Secrets.** Two gitignored files, never printed, never sent to the LLM or HCS:

- `.env`: agent runtime (hot id, agent key, treasury id, topic id, LLM provider and key, budget, book size).
- `.env.owner`: the owner's Portal account (`OPERATOR_ID`, `OPERATOR_KEY`). Read only by `setup:accounts` and
  `cosign`. The worker never loads it, so it can never produce the owner's half of the treasury signature.

Key settings in `.env`: `LLM_PROVIDER` (`anthropic` | `openai-compatible` | `stub`), `ANTHROPIC_API_KEY`,
`LLM_MODEL`, `LLM_DAILY_BUDGET_USD` (default 3), `BOOK_START_USD` (default 2000), `REPLAY_DAYS` (default 90),
`API_PORT` (default 8787), `CONTROL_TOKEN` (enables pause/resume).

**Read-only start (no keys):**

```bash
npm run probe                  # mainnet pools 9/160, testnet pools, Chainlink, mint fee, mirror lag
npm run history:fetch -- 90    # cache 90 days of mainnet candles and pool-9 swaps in SQLite (resumable)
npm run replay -- tune         # TUNE grid (engine only) -> config/frozen-params.json
npm run replay -- test         # engine-only TEST run -> REPLAY_RESULTS.md
npm run replay -- baselines    # baselines as their own runs (dashboard)
npm run api                    # dashboard at http://127.0.0.1:8787
```

**Testnet (one-time setup, then the agent):**

```bash
npm run setup:accounts                         # agent key, hot, 2-of-2 treasury, associations, HCS topic
npx tsx scripts/setup-position.ts --dry-run    # D1 human setup: show the ±5% plan (read-only)
npx tsx scripts/setup-position.ts              # D1 human setup: swap + mint (refuses if a V2 position exists)

npm run worker -- --dry-run --once             # one full cycle; reads everything, submits nothing
npm run worker -- --once                       # one live cycle: testnet txs if executed, HCS receipt
npm run worker                                 # live loop: hourly cycles, 5-minute checks
```

The worker needs frozen parameters for the current engine version (`config/frozen-params.json`, written by
`replay -- tune`). On startup it reconciles open actions, asserts there is no WHBAR allowance and refreshes
pending top-ups before anything new is submitted.

**Accountability and human approval:**

```bash
npm run verify -- <hcs-seq>                    # recompute a published decision
npm run verify -- --cycle <cycleId>            # recompute a stored (e.g. replay) cycle
npm run cosign -- --list                       # pending treasury -> hot top-ups
npm run cosign -- <scheduleId>                 # owner co-signs (ScheduleSign)
npm run replay -- test --llm                   # full agent on TEST: needs an LLM key, prints the estimate, then --yes
curl -X POST -H "Authorization: Bearer $CONTROL_TOKEN" http://127.0.0.1:8787/api/control/pause
```

**Tests:**

```bash
npm test                       # vitest
npm run typecheck              # tsc --noEmit
npm run smoke                  # opt-in, spends testnet HBAR: on-chain V1/V2 smoke tests
npm run guardrails-smoke       # opt-in, spends testnet HBAR: HCS receipt + scheduled top-up
```

Read-only API: `/api/state`, `/api/decisions`, `/api/decisions/:id`, `/api/decisions/:id/snapshot`,
`/api/grades`, `/api/receipts`, `/api/actions`, `/api/marks`, `/api/runs`, `/api/replay`.

## 9. Decisions and limitations

### Decisions log (PRD §16)

| Id | Decision |
|---|---|
| D1 | Managed-position start: a labeled human script mints a ±5% position, and the agent manages it (keep, widen, re-center, exit, range-order exit). Trades are never forced. |
| D2 | Mirror mode: decisions come from the mainnet paper book; the testnet rail copies the shape; no reaction to testnet drift. |
| D3 | Oracle: Chainlink HBAR/USD on Hedera testnet (Pyth Hermes now needs an API key). |
| D4 | Book: $2,000 paper, configurable, with a NAV ledger and two benchmarks (unmanaged start, hold). |
| D5 | Environment: Node ≥ 24.22.1 (24.23.0 pinned); package versions pinned to what the npm safety wrapper accepts. |
| D6 | ENS mainnet bonus: undecided; the ENS addition is not built. |
| D7 | Replay: 90 days (warm-up 1–7, tune 8–60, test 61–90). |
| D8 | Production LLM: choose Haiku vs Sonnet after an A/B on about 50 sampled decisions; pending an API key (stub meanwhile). |

Other scope decisions: one agent (strategy variants are engine parameters, not agents); SaucerSwap V3 order
book excluded (testnet API down, no mainnet liquidity); V1 kept as a genuine alternative; the LLM is called
through the SDK directly with native structured output.

### Limitations

- **Paper book.** The $2,000 book is MAINNET SHADOW (PAPER); no mainnet funds are used.
- **Testnet prices are odd.** Testnet pools are bot-driven and far from mainnet (≈1.97 USDC/HBAR vs ≈$0.043 on
  2026-12-05), so rail PnL is economically meaningless. The rail is sized by available testnet funds.
- **Book costs are modeled:** measured testnet gas and HTS fees valued at the Chainlink price (at the pool
  price in replay, which has no oracle history), plus the pool-9 swap fee and a linear impact model (2 bp per $1k).
- **The book is a price taker.** Neither the paper book nor the testnet rail touches the mainnet pool, so the
  book assumes the real price path would have been the same had its position existed. What is modeled: the fee
  share ℓ/(L+ℓ) on every real swap with our own liquidity in the denominator (we never claim fees that went to
  others), and the fee plus estimated price impact of our own rebalancing swaps, charged as a cost. Adding or
  removing liquidity at the current price does not move the price; only swaps do. What is not modeled: a
  deeper pool would have damped other traders' price impact, other LPs might have reacted to us, and real
  mainnet slippage or failures. Size of the effect, measured on pool-9 swaps over the 30 days to 2026-12-04: a
  $2,000 ±5% position is about 0.5% of the pool's active liquidity at the price (median), and up to about
  2.5–3.6% at the thinnest 10% of moments (±10%: 0.25%, up to 1.3%). Arbitrage ties pool 9 to outside markets,
  so the extra depth mainly changes how much arbitrage volume is needed, not where the price goes. The
  approximation holds at this size; at roughly 100× the book it would not, and the engine would need an
  own-impact model or real execution. The testnet rail cannot close this gap: its pool does react to our
  transactions, but it is a different market and never a decision input (D2).
- **Range exits are graded on 5-minute closes,** so brief intra-candle excursions are missed.
- **The LLM decision step is pending an `ANTHROPIC_API_KEY`.** Live and replay currently run the engine-only
  stub; the TEST `--llm` run and the D8 model A/B have not run.
- **Inventory drift.** The engine scores against holding its *current* tokens and has no "rebalance to a target
  mix" candidate, so after an exit the book keeps the token mix the range left it with.
- **One TEST window** is one market path; treat it as evidence about behavior, not an expected return.
- The Hedera Agent Kit plugin is used for submission through its `CUSTOM_EXECUTE_TX` strategy (our executor signs and submits so intents and signed bytes are persisted first); the kit's LangChain toolkit is not used, because the LLM never calls tools.
- Schedule expiry and `ScheduleDelete` paths are implemented but not yet exercised on-chain.
- The optional ENS (ERC-8004 identity) and Uniswap v4 additions are not built.

## 10. Repo map

| Path | Contents |
|---|---|
| `src/data/` | mainnet/testnet readers, history cache (candles, swaps, hourly state), tick profile, `DataSource` (live and historical) |
| `src/engine/` | CLMM math, PRNG, volatility, path generation, candidates, costs, `evaluate`, realized-path valuation |
| `src/agent/` | decision step: prompt, schema, validation, budget, LLM providers (anthropic, openai-compatible, stub) |
| `src/policy/` | policy gate config and checks |
| `src/exec/` | mirror-mode planning and execution, transaction executor with persisted intents |
| `src/venues/` | SaucerSwap V1/V2 testnet adapter (mint, exit, burn, swap, positions) and shared calldata encoders |
| `src/adapters/agentkit/` | Hedera Agent Kit v4 plugin `liquidityos-saucerswap`: typed V2/V1/allowance tools, policy and recording hooks, executor route |
| `src/ledger/` | HCS receipts: build, hash, publish, fetch |
| `src/treasury/` | scheduled treasury → hot top-ups and their mirror checks |
| `src/book/` | the paper book ledger and its benchmarks |
| `src/core/` | the shared `AgentLoop`, triggers and replay gate context |
| `src/live/` | live hooks (gate inputs, execution, receipts, grades), reconciliation, lock, frozen params |
| `src/replay/` | windows, tuning grid, baselines, metrics, LLM dev/A-B guards, REPLAY_RESULTS.md writer |
| `src/grading/` | regret, forecast percentile, calibration |
| `src/verify/` | `verify` checks |
| `src/api/` | read-only Hono API over SQLite plus pause/resume |
| `src/store/`, `src/hedera/`, `src/lib/`, `src/config/`, `src/abi/` | SQLite schema, Hedera clients, hashing/HTTP/mirror helpers, env and constants, ABIs |
| `src/worker.ts` | live worker entry point |
| `web/` | no-build dashboard (served by the API) |
| `scripts/` | probe, history fetch, account and D1 setup, replay, verify, cosign, smoke tests, `diag-*` diagnostics |
| `tests/` | vitest suites per module |
| `config/` | public testnet ids, frozen engine parameters |
| `data/` | `evidence.jsonl` (every on-chain transaction), replay outputs; the SQLite DB and logs stay local (gitignored) |
