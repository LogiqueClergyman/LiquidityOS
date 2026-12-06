# LiquidityOS: 5-minute demo script

Hosted app (static, for judges): https://logiqueclergyman.github.io/LiquidityOS/
Local app with live mode and owner config: `npm run api`, then http://127.0.0.1:8787/

All numbers are labelled REPLAY (simulated on historical mainnet data with the live agent loop, no lookahead) or
TESTNET (real Hedera testnet transactions mirroring a $2,000 paper pot). None of them is profit.

## 0:00 to 0:30, the pitch (Overview)

Open the **Overview** tab.

> "LiquidityOS is an LLM agent that runs a $2,000 liquidity pot across four SaucerSwap pools on Hedera. The LLM is
> the decision-maker. A deterministic engine is its calculator and its validator: it simulates every proposal and
> refuses anything that breaks a weekly risk budget or the owner's mandate. Every executed decision is mirrored as
> real Hedera testnet transactions, and every decision, including HOLD, gets an HCS receipt that anyone can
> re-check."

Point at the "How it decides" strip: trigger → LLM investigates with tools → proposes → engine validates →
testnet execution → HCS receipt → `verify`.

## 0:30 to 1:45, is it smart? (held-out results)

Stay on **Overview**, then open **Compare models**.

- These windows were **held out**: the prompt and every parameter were frozen before any LLM saw them.
- Same pot, data and costs; only the decider changes: engine alone, NVIDIA Nemotron 3.5 Super, Gemini 4 Hydrogen.
- Every decider beat holding the tokens and a passive LP, and stayed inside the 3% weekly loss budget (no held-out
  week lost money against hold).
- Be honest about noise: one week is one observation. The repeated Gemini passes show run-to-run spread (week B:
  +$22 on one pass, +$33 on another). That is why there is a continuous 13-week HOLDOUT-2 run: open Compare, window
  "HOLDOUT-2 (13 weeks, continuous)".
- Gemini 4 Hydrogen: **+$203.08 vs hold** over 89 held-out days. Engine alone: +$114.16. Passive LP: +$129.98.
  The worst rolling week was a 0.80% loss against the 3% budget. LLM cost: $5.52 for 418 sessions.
- Say it plainly: the naive incentive farmer earned more (+$374.58). It concentrates where the agent's risk budget
  and mandate refuse to go. The LLM closed a third of that gap compared with the engine alone.

## 1:45 to 3:15, one decision, end to end (Run explorer)

Open **Run explorer** → Held-out week A → Gemini 4 Hydrogen → pass 1. Click the orange diamond (a session that
**deviated from the engine**).

- The engine's own pick: SAUCE/HBAR V2 ±0.6% at 25% with a re-centre rule.
- Gemini chose to **split** across USDC/HBAR V1 and SAUCE/HBAR V2, citing the simulated worst week (1.92% < 3%),
  stress (3.61% < 6%) and the edge over HOLD ($15.17).
- Day-1 and day-7 grades show what that choice actually earned against HOLD afterwards.
- Below: the worst week against the budget, where the excess came from (swap fees, LARI incentives, staking, costs,
  price effect), and the process stats (sessions, deviations, rejected submissions it corrected, LLM cost, request
  reliability).

## 3:15 to 4:15, it is live and it is accountable (Live)

Open **Live** (local app connected to the running worker, or the exported evidence on the hosted app).

- The worker runs on current mainnet prices with Gemini 4 Hydrogen. Its first decision (HCS #37) proposed
  SAUCE/HBAR V2 ±0.6% at 15% with a re-centre rule. The engine's pick was 10%. The proposal was validated (one
  rejected attempt, then accepted), co-signed through the 2-of-2 treasury (auto on testnet) and executed as testnet
  transactions.
- Run `npm run verify -- 37`. It re-derives the snapshot, the request bytes, every tool output, both validations,
  the session replay, the policy gate and the two testnet transactions: **26 checks, PASS**.

## 4:15 to 5:00, owner control and wrap-up (Config)

Open **Config** (local app).

- The owner sets the risk appetite, the mandate, the session budget, owner signing (auto is testnet-only) and the
  LLM profile. The server enforces the hard limits, not the UI. Pause takes effect at the next cycle.
- LLM adapters can be switched: NVIDIA, Gemini (standard or Flex tier with automatic fallback), Anthropic. Every run
  records its model, so models can be compared side by side as better ones arrive.

> "An LLM that thinks, an engine that checks, a chain that remembers."
