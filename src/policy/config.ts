/**
 * Policy gate configuration (PRD §6, layer 1). Every limit lives here with a testnet default.
 *
 * Units: USD amounts are in BOOK terms (the mainnet-shadow paper book), HBAR amounts are whole
 * HBAR, times are seconds, slippage/divergence are basis points.
 *
 * The allowlist holds the only contracts the executor may call or approve as a spender.
 * The WHBAR *contract* 0.0.15057 is forbidden by schema (and hard-denied again in the gate),
 * per the SaucerSwap WHBAR advisory.
 */
import { z } from 'zod';
import { TESTNET } from '../config/constants.ts';

/** Contracts that may never be called or approved, whatever the config says. */
export const FORBIDDEN_CONTRACTS: readonly string[] = [TESTNET.whbarContractForbidden];

/** Testnet SaucerSwap contracts the executor uses (call targets and allowance spenders). */
export const DEFAULT_ALLOWLIST: readonly string[] = [
  TESTNET.saucer.v2.positionManager, // NPM 0.0.1308184
  TESTNET.saucer.v2.swapRouter, // 0.0.1414040
  TESTNET.saucer.v2.quoterV2, // 0.0.1390002
  TESTNET.saucer.v2.factory, // 0.0.1197038
  TESTNET.saucer.v2.pool.id, // 0.0.9283328
  TESTNET.saucer.v1.router, // RouterV3 0.0.19264
  TESTNET.saucer.v1.factory, // 0.0.9959
  TESTNET.saucer.v1.pair.id, // 0.0.2661044
  // Earning mode (research/12 §9): the testnet MasterChef is called (farm deposit / withdraw) and approved as the
  // V1 LP spender. The SAUCE twins are reached through the NPM / routers above (pools are never called directly).
  // Verified on-chain 2026-12-05 (config/pools.testnet.json): sauce() = 0.0.1183558, 4 farms.
  '0.0.1187175', // MasterChef (testnet)
];

/** Maximum schedule expiry accepted by the network (62 days). */
export const MAX_SCHEDULE_EXPIRY_SEC = 5_356_800;

const entityId = z.string().regex(/^\d+\.\d+\.\d+$/, 'expected a Hedera entity id "shard.realm.num"');

export const PolicyConfigSchema = z
  .object({
    /** Largest notional a single action may move (book USD). */
    perActionMaxUsd: z.number().positive().default(600),
    /** Sum of action notionals per UTC day (book USD). */
    dailyTurnoverMaxUsd: z.number().positive().default(3000),
    /** Max slippage tolerated when setting minimum outputs (1% = 100 bps). */
    maxSlippageBps: z.number().int().nonnegative().max(10_000).default(100),
    /** Minimum HBAR kept in the hot account for gas. */
    minHotHbarReserve: z.number().nonnegative().default(20),
    /** Max age of the market snapshot at decision time. */
    maxSnapshotAgeSec: z.number().positive().default(180),
    /** Max mirror-node lag (now − latest block end). */
    maxMirrorLagSec: z.number().positive().default(15),
    /** Max |pool price − oracle| / oracle. */
    maxOracleDivergenceBps: z.number().positive().default(200),
    /** Max age of the oracle round. */
    maxOracleAgeSec: z.number().positive().default(3600),
    /** Minimum time between two actions. */
    cooldownSec: z.number().nonnegative().default(900),
    /** Working-capital cap of the hot account; needing more requires a co-signed treasury top-up. */
    hotCapHbar: z.number().positive().default(150),
    /** Contract ids the executor may call or approve. */
    allowlistContracts: z.array(entityId).default([...DEFAULT_ALLOWLIST]),
    /** Expiry of a scheduled treasury → hot top-up (6 h; the network default of 30 min is too short). */
    scheduleExpirySec: z.number().int().positive().max(MAX_SCHEDULE_EXPIRY_SEC).default(21_600),
  })
  .superRefine((cfg, ctx) => {
    for (const id of cfg.allowlistContracts) {
      if (FORBIDDEN_CONTRACTS.includes(id)) {
        ctx.addIssue({ code: 'custom', path: ['allowlistContracts'], message: `contract ${id} is forbidden (WHBAR contract) and may never be allowlisted` });
      }
    }
  });

export type PolicyConfig = z.infer<typeof PolicyConfigSchema>;
export type PolicyConfigInput = z.input<typeof PolicyConfigSchema>;

/** Parse a (partial) config; missing fields take the testnet defaults. Throws on invalid values. */
export function policyConfig(overrides: PolicyConfigInput = {}): PolicyConfig {
  return PolicyConfigSchema.parse(overrides);
}

/** The testnet defaults. */
export const DEFAULT_POLICY: PolicyConfig = policyConfig();

/**
 * Snapshot-age limit of the LIVE agent mode (earn-1.1.0). Its snapshot holds 30 days of 5-minute and hourly series
 * across four pools plus the liquidity window's swaps; building it from the live source takes 2–5 minutes before the
 * gate runs, so the base limit (180 s, a one-pool snapshot) would block every decision. Price drift during the build
 * stays bounded by the oracle check (Chainlink read at gate time vs the snapshot's pool price, ≤ maxOracleDivergenceBps)
 * and the executor's fresh quotes with min-out slippage limits. Stored in the run's params; verify uses that value.
 */
export const AGENT_LIVE_MAX_SNAPSHOT_AGE_SEC = 600;

export function agentLivePolicy(base: PolicyConfigInput = {}): PolicyConfig {
  return policyConfig({ ...base, maxSnapshotAgeSec: AGENT_LIVE_MAX_SNAPSHOT_AGE_SEC });
}

/**
 * Limits in a flat numeric form (e.g. for the LLM payload's `policy.limits` and the UI).
 * Contains no ids or secrets.
 */
export function policyLimits(cfg: PolicyConfig): Record<string, number> {
  return {
    perActionMaxUsd: cfg.perActionMaxUsd,
    dailyTurnoverMaxUsd: cfg.dailyTurnoverMaxUsd,
    maxSlippageBps: cfg.maxSlippageBps,
    minHotHbarReserve: cfg.minHotHbarReserve,
    maxSnapshotAgeSec: cfg.maxSnapshotAgeSec,
    maxMirrorLagSec: cfg.maxMirrorLagSec,
    maxOracleDivergenceBps: cfg.maxOracleDivergenceBps,
    maxOracleAgeSec: cfg.maxOracleAgeSec,
    cooldownSec: cfg.cooldownSec,
    hotCapHbar: cfg.hotCapHbar,
  };
}
