# Integration status

Every row was run against the live network; no response or transaction ID here is fabricated.
Times are UTC. Network for execution: **Hedera testnet**. Mainnet is used **read-only** for market signals.

## Accounts (created by `npm run setup:accounts`)

| Role | ID | Notes |
|---|---|---|
| Hot (agent) | [0.0.11735398](https://hashscan.io/testnet/account/0.0.11735398) | ECDSA, EVM `0x8595111b92f7a92498ac3788e6fcfda3f4bd8158`, explicit associations only |
| Treasury | [0.0.11735399](https://hashscan.io/testnet/account/0.0.11735399) | 2-of-2 threshold key {agent, owner}; the agent process never holds the owner key |
| Decision receipts topic | [0.0.11735401](https://hashscan.io/testnet/topic/0.0.11735401) | submit key = agent, admin key = owner |

## Read-only probes (`npm run probe`) — 2026-12-04

| Source | Status | Observation |
|---|---|---|
| Mainnet SaucerSwap V2 pool 9 (signal) | PASS | S ≈ $0.0463/HBAR, fee 1500, tick spacing 30, LP share 0.75 |
| Mainnet SaucerSwap V1 pool 160 | PASS | S ≈ $0.0465/HBAR (LP supply read from the HTS LP token; the pair has no `totalSupply()`) |
| Testnet V2 pool 0.0.9283328 | PASS | fee 3000, spacing 60, LP share 5/6 |
| Testnet V1 pair 0.0.2661044 | PASS | |
| Chainlink HBAR/USD (Hedera testnet) | PASS | 0.0464, updated within ~2 minutes |
| V2 mint fee | PASS | 500,000,000 tinycent ≈ 1.068 HBAR |
| Testnet mirror lag | PASS | ~1.8 s |
| V3 order book testnet API | DOWN (503) | excluded from the decision space (PRD decision log) |

## On-chain smoke tests (`npm run smoke`) — 2026-12-04, all PASS

| Step | Result | Gas used | Fee (HBAR) | Evidence |
|---|---|---|---|---|
| V1 swap 150 HBAR → 373.65 USDC (`swapExactETHForTokens`, minOut 99.5% of quote) | SUCCESS | 143,937 | 0.2605 | [tx](https://hashscan.io/testnet/transaction/0.0.11735398-1796421379-739414154) |
| V2 **single-sided range order** mint (2 HBAR, range below price) | SUCCESS | 752,616 | 1.3622 | [tx](https://hashscan.io/testnet/transaction/0.0.11735398-1796421387-053986241) |
| V2 exit: decrease + collect USDC→us + collect WHBAR→NPM + unwrapWHBAR (mins = 99% of mirror simulation) | SUCCESS | 941,495 | 1.7041 | [tx](https://hashscan.io/testnet/transaction/0.0.11735398-1796421394-827730898) |
| NFT allowance → position manager | SUCCESS | — | 1.0677 | [tx](https://hashscan.io/testnet/transaction/0.0.11735398-1796421401-384269150) |
| V2 burn | SUCCESS | 71,107 | 0.1287 | [tx](https://hashscan.io/testnet/transaction/0.0.11735398-1796421405-267571828) |
| USDC allowance → position manager (exact amount) | SUCCESS | — | 1.0677 | [tx](https://hashscan.io/testnet/transaction/0.0.11735398-1796421418-843171361) |
| V2 two-sided ±10% mint (≈20 HBAR + 38.9 USDC) | SUCCESS | 709,956 | 1.2850 | [tx](https://hashscan.io/testnet/transaction/0.0.11735398-1796421425-861931055) |
| V2 exit (two collects + unwrap) | SUCCESS | 978,837 | 1.7717 | [tx](https://hashscan.io/testnet/transaction/0.0.11735398-1796421431-180808042) |
| V2 burn (after NFT allowance) | SUCCESS | 71,107 | 0.1287 | [tx](https://hashscan.io/testnet/transaction/0.0.11735398-1796421438-841660181) |
| USDC allowance → V1 router | SUCCESS | — | 1.0677 | [tx](https://hashscan.io/testnet/transaction/0.0.11735398-1796421446-530576640) |
| V1 `addLiquidityETH` (20 USDC) | SUCCESS | 256,850 | 0.4649 | [tx](https://hashscan.io/testnet/transaction/0.0.11735398-1796421451-576129959) |
| LP allowance → V1 router | SUCCESS | — | 1.0677 | [tx](https://hashscan.io/testnet/transaction/0.0.11735398-1796421457-516621721) |
| V1 `removeLiquidityETH` | SUCCESS | 2,368,198 | 4.2864 | [tx](https://hashscan.io/testnet/transaction/0.0.11735398-1796421462-603754741) |

Measured cost inputs (feed the engine's cost model): V2 re-center ≈ mint 1.36 + exit 1.70–1.77 (+1.07 per allowance) HBAR;
V1 removal is the most expensive single call (2.37M gas, 4.29 HBAR).

Findings confirmed on-chain:
- A single-sided V2 range order works (previously only simulated).
- The two-collect exit returns native HBAR and leaves **no WHBAR** in the account.
- Gas is charged on gas used (e.g. 752,616 used of a 2,000,000 limit).

## Guardrails and audit (`npm run guardrails-smoke`, `npm run cosign`) — 2026-12-04, PASS

| Step | Result | Evidence |
|---|---|---|
| HCS decision receipt published by the agent key (seq 2), read back from the mirror, payer = hot, decision hash valid | PASS | [topic 0.0.11735401](https://hashscan.io/testnet/topic/0.0.11735401) |
| Agent proposes scheduled transfer treasury → hot (2 HBAR, 6 h expiry), signed by the agent key only | PASS | [schedule 0.0.11735969](https://hashscan.io/testnet/schedule/0.0.11735969) |
| `npm run cosign -- --list` decodes the pending schedule and checks it is a plain treasury → hot HBAR transfer | PASS | — |
| Owner co-signs with `ScheduleSign` (owner key from `.env.owner` only) → schedule executes | PASS | [ScheduleSign tx](https://hashscan.io/testnet/transaction/0.0.11725477-1796424183-361162390) |
| Inner transfer executed (consensus 1796424188.676841105) | SUCCESS | — |

## Pending

| Item | Status |
|---|---|
| Schedule expiry and `ScheduleDelete` paths | NOT RUN |
| `verify` CLI over a full decision receipt | NOT RUN (needs the live loop) |
| LLM decision step (Anthropic) | NOT RUN — waiting for API key; stub provider in use |
