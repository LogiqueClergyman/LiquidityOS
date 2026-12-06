# LiquidityOS: demo video script (2:08)

Hosted app: https://logiqueclergyman.github.io/LiquidityOS/ · Video: `submission/LiquidityOS-demo.mp4` (1080p, generated
from the live app with narration). Re-record the narration in your own voice over the same screens if you prefer.

| # | Screen | Narration |
|---|---|---|
| 1 | Title card | Meet LiquidityOS. An autonomous AI agent that manages a two-thousand-dollar liquidity pot on Hedera's SaucerSwap, and proves every single move on-chain. |
| 2 | Web app · Overview | The language model makes the decisions. A deterministic engine is its calculator and its guard rail. It simulates every proposal, and refuses anything that breaks a weekly risk budget or the owner's mandate. Every executed decision is mirrored as real Hedera testnet transactions, with a receipt on the Hedera Consensus Service. |
| 3 | Compare models · HOLDOUT-2 (13 weeks) | We froze the prompt and every parameter, then ran the agent on thirteen held-out weeks it had never seen. Gemini 4 Hydrogen and Claude Sonnet both earned about two hundred dollars over holding. Nearly double the engine alone. And the worst week stayed under one percent, against a three percent budget. |
| 4 | Run explorer · Gemini week A · deviated session | Every decision is inspectable. Here, the agent deviated from the engine's pick, split across two pools, and cited its simulated worst week and stress loss. One day and seven days later, we grade what that choice actually earned. |
| 5 | Compare models · Development week | Model choice matters. In a losing week, every model lost around a hundred dollars. Except Claude Opus, which de-risked early, and lost under twenty-three dollars, in two separate runs. |
| 6 | Run explorer · Live Claude Opus (testnet) | And it runs live today. Claude Opus prices the pot on current mainnet data, overrides the engine when it can justify it, and executes on Hedera testnet through a two-of-two treasury. Exit, burn, two swaps, and a new range. All confirmed. |
| 7 | npm run verify -- 44 (30 checks PASS) | Nothing has to be taken on trust. Anyone can run verify on a receipt. It rebuilds the snapshot, every request byte, every tool output and validation, the policy gate, and checks every testnet transaction. Thirty checks. Pass. |
| 8 | Config (owner, local API) | The owner stays in control. Risk appetite, mandate, session budget, owner signing and the model itself are set from the dashboard, and the server enforces the hard limits. Models are switchable adapters, compared side by side on the same data. |
| 9 | Closing card | LiquidityOS. An LLM that thinks. An engine that checks. A chain that remembers. |
