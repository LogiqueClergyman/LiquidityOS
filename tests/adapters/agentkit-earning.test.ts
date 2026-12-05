/**
 * Earning-mode generalization of the liquidityos-saucerswap plugin (src/adapters/agentkit) and the earning rail
 * (src/venues/portfolio-rail.ts): pool-2 twin (token0 = WHBAR) mint / two-collect exit, HBAR↔SAUCE swaps, V1 SAUCE pair,
 * MasterChef farms, HTS association and native staking. No network: RETURN_BYTES dry runs, an offline Executor and a
 * fake mirror. Every number is synthetic.
 */
import { AgentMode, BaseTransactionTool, classifyToolResult, handleTransaction, type Context, type Tool } from '@hashgraph/hedera-agent-kit';
import {
  AccountAllowanceApproveTransaction,
  AccountId,
  AccountUpdateTransaction,
  Client,
  ContractExecuteTransaction,
  ContractId,
  Hbar,
  PrivateKey,
  TokenAssociateTransaction,
  Transaction,
} from '@hiero-ledger/sdk';
import { hexlify, Interface, solidityPacked, type Result } from 'ethers';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { decodeSaucerCalls, inspectTransaction, LiquidityOsPolicy } from '../../src/adapters/agentkit/hooks.ts';
import { createLiquidityOsTools, ExecutorStrategy, LIQUIDITYOS_TOOLS, PLUGIN_NAME, setActionMeta, WRITE_TOOL_METHODS, type LiquidityOsPluginOptions, type TxRunner } from '../../src/adapters/agentkit/plugin.ts';
import { AgentKitRoute, toolCallFor } from '../../src/adapters/agentkit/route.ts';
import { executePortfolioMirror, type PortfolioPlan } from '../../src/exec/mirror-portfolio.ts';
import { Executor, type RunOptions, type TxOutcome } from '../../src/exec/tx.ts';
import type { MirrorClient } from '../../src/lib/mirror.ts';
import { DEFAULT_POLICY } from '../../src/policy/config.ts';
import type { DB } from '../../src/store/db.ts';
import { PortfolioRail } from '../../src/venues/portfolio-rail.ts';
import {
  farmDepositCall,
  farmWithdrawCall,
  longZero,
  masterChefIface,
  MAX_U128,
  npmIface,
  quoterIface,
  routerV1Iface,
  routerV2Iface,
  TESTNET_SAUCER as A,
  v1AddCall,
  v1AddTokenCall,
  v1RemoveTokenCall,
  v1SwapExactInCall,
  v2ExitCall,
  v2MintCall,
  v2Path,
  v2PoolSpec,
  v2SwapExactInCall,
  type SwapDir,
} from '../../src/venues/saucerswap-calls.ts';
import { SaucerSwapRail, type RailReads } from '../../src/venues/saucerswap.ts';
import { v1Twin } from '../../src/venues/testnet-pools.ts';
import { memDb } from '../live/fakes.ts';

const HOT_ID = '0.0.7777';
const HOT_EVM = '0x00000000000000000000000000000000abcdef01';
const NOW_MS = 1_796_428_800_000;
const NOW_SEC = NOW_MS / 1000;
const DEADLINE = NOW_SEC + 600;
const D = BigInt(DEADLINE);
const FORBIDDEN = '0.0.15057';

const client = Client.forTestnet();
afterAll(() => client.close());

const lc = (x: unknown) => String(x).toLowerCase();
const opts = (over: Partial<LiquidityOsPluginOptions> = {}): LiquidityOsPluginOptions => ({ hotId: HOT_ID, hotEvm: HOT_EVM, now: () => NOW_MS, tokenBalance: async () => 10n ** 12n, ...over });
const toolsFor = (over: Partial<LiquidityOsPluginOptions> = {}): Map<string, Tool> => new Map(createLiquidityOsTools(opts(over)).map((t) => [t.method, t]));
const dryCtx = (): Context => ({ mode: AgentMode.RETURN_BYTES, accountId: HOT_ID });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW_MS);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

class FakeRunner implements TxRunner {
  calls: Array<{ kind: string; tx: Transaction }> = [];
  async run(kind: string, _venue: string, _params: unknown, tx: Transaction, _d?: string, o?: RunOptions): Promise<TxOutcome> {
    this.calls.push({ kind, tx });
    o?.onSubmitting?.({ actionId: 'act-1', txId: `${HOT_ID}@${NOW_SEC}.000000001` });
    return { actionId: 'act-1', txId: `${HOT_ID}@${NOW_SEC}.000000001`, mirrorTxId: `${HOT_ID}-${NOW_SEC}-000000001`, status: 'SUCCESS', gasUsed: 1, feeTinybar: 2, hashscan: 'https://hashscan.io/testnet/transaction/x' };
  }
}

// ---------------------------------------------------------------------------------------------
// Dry runs of the generalized and the new tools
// ---------------------------------------------------------------------------------------------

interface DryCase {
  name: string;
  method: string;
  args: Record<string, unknown>;
  spec: { contractId: string; data: string; gas: number; payableTinybar: bigint };
  check: (d: { fn: string; args: Result }[]) => void;
}

const P2 = v2PoolSpec('v2:2');
const dryCases: DryCase[] = [
  {
    name: 'v2 mint on the pool-2 twin (token0 = WHBAR: HBAR is amount0, sent as value)',
    method: LIQUIDITYOS_TOOLS.V2_MINT,
    args: { pool: 'v2:2', tickLower: -7020, tickUpper: -6840, amount0Desired: '5000000000', amount1Desired: '2400000000', amount0Min: '4950000000', amount1Min: '2376000000', feePayTinybar: '110210001', slippageBps: 100, deadline: DEADLINE },
    spec: v2MintCall({ tickLower: -7020, tickUpper: -6840, amount0Desired: 5_000_000_000n, amount1Desired: 2_400_000_000n, amount0Min: 4_950_000_000n, amount1Min: 2_376_000_000n, recipient: HOT_EVM, deadline: D, feePayTinybar: 110_210_001n }, A, 'v2:2'),
    check: (calls) => {
      expect(calls.map((c) => c.fn)).toEqual(['mint', 'refundETH']);
      const m = calls[0]!.args[0] as Result;
      expect([lc(m.token0), lc(m.token1), Number(m.fee), Number(m.tickLower), Number(m.tickUpper)]).toEqual([lc(A.whbarEvm), lc(A.sauceEvm), 3000, -7020, -6840]);
      expect(lc(m.recipient)).toBe(lc(HOT_EVM));
    },
  },
  {
    name: 'v2 exit on the pool-2 twin (two-collect: SAUCE → us, WHBAR → NPM, unwrap the HBAR-side min)',
    method: LIQUIDITYOS_TOOLS.V2_EXIT,
    args: { pool: 'v2:2', serial: 77, liquidity: '1000', amount0Min: '490000000', amount1Min: '23000000', slippageBps: 100, deadline: DEADLINE },
    spec: v2ExitCall({ serial: 77, liquidity: 1000n, amount0Min: 490_000_000n, amount1Min: 23_000_000n, recipient: HOT_EVM, deadline: D }, A, 'v2:2'),
    check: (calls) => {
      expect(calls.map((c) => c.fn)).toEqual(['decreaseLiquidity', 'collect', 'collect', 'unwrapWHBAR']);
      const c0 = calls[1]!.args[0] as Result;
      const c1 = calls[2]!.args[0] as Result;
      expect([lc(c0.recipient), c0.amount0Max, c0.amount1Max]).toEqual([lc(HOT_EVM), 0n, MAX_U128]); // SAUCE (token1) → us
      expect([lc(c1.recipient), c1.amount0Max, c1.amount1Max]).toEqual([lc(longZero(A.npmId)), MAX_U128, 0n]); // WHBAR (token0) → NPM
      expect([calls[3]!.args[0], lc(calls[3]!.args[1])]).toEqual([490_000_000n, lc(HOT_EVM)]); // unwrap the HBAR (token0) minimum
    },
  },
  ...(['hbar->sauce', 'sauce->hbar'] as const).flatMap((direction): DryCase[] => {
    const hbarIn = direction === 'hbar->sauce';
    const [amountIn, minOut] = hbarIn ? [1_000_000_000n, 46_000_000n] : [500_000_000n, 1_000_000_000n];
    return [
      {
        name: `v2 swap ${direction} (single hop on the pool-2 twin fee tier)`,
        method: LIQUIDITYOS_TOOLS.V2_SWAP_EXACT_IN,
        args: { direction, amountIn: amountIn.toString(), minOut: minOut.toString(), slippageBps: 100, deadline: DEADLINE },
        spec: v2SwapExactInCall({ direction, amountIn, minOut, recipient: HOT_EVM, deadline: D }),
        check: (calls) => {
          expect(calls.map((c) => c.fn)).toEqual(hbarIn ? ['exactInput', 'refundETH'] : ['exactInput', 'unwrapWHBAR']);
          const p = calls[0]!.args[0] as Result;
          expect(p.path).toBe(solidityPacked(['address', 'uint24', 'address'], hbarIn ? [A.whbarEvm, 3000, A.sauceEvm] : [A.sauceEvm, 3000, A.whbarEvm]));
          expect(p.path).toBe(v2Path(direction));
          expect(lc(p.recipient)).toBe(hbarIn ? lc(HOT_EVM) : lc(longZero(A.routerV2Id)));
          expect(p.amountOutMinimum).toBe(minOut);
        },
      },
      {
        name: `v1 swap ${direction}`,
        method: LIQUIDITYOS_TOOLS.V1_SWAP_EXACT_IN,
        args: { direction, amountIn: amountIn.toString(), minOut: minOut.toString(), slippageBps: 50, deadline: DEADLINE },
        spec: v1SwapExactInCall({ direction, amountIn, minOut, recipient: HOT_EVM, deadline: D }),
        check: (calls) => {
          if (hbarIn) {
            expect(calls.map((c) => c.fn)).toEqual(['swapExactETHForTokens']);
            expect([calls[0]!.args[0], (calls[0]!.args[1] as string[]).map(lc), lc(calls[0]!.args[2])]).toEqual([minOut, [lc(A.whbarEvm), lc(A.sauceEvm)], lc(HOT_EVM)]);
          } else {
            expect(calls.map((c) => c.fn)).toEqual(['swapExactTokensForETH']);
            expect([calls[0]!.args[0], calls[0]!.args[1], (calls[0]!.args[2] as string[]).map(lc)]).toEqual([amountIn, minOut, [lc(A.sauceEvm), lc(A.whbarEvm)]]);
          }
        },
      },
    ];
  }),
  {
    name: 'v1 add on the SAUCE pair (addLiquidityETH(SAUCE, …))',
    method: LIQUIDITYOS_TOOLS.V1_ADD_LIQUIDITY,
    args: { pair: 'v1:156', tokenAmount: '100000000', minToken: '99000000', minHbar: '178000000', hbarPayTinybar: '181800000', slippageBps: 100, deadline: DEADLINE },
    spec: v1AddTokenCall('v1:156', { amountToken: 100_000_000n, minToken: 99_000_000n, minHbar: 178_000_000n, hbarPayTinybar: 181_800_000n, recipient: HOT_EVM, deadline: D }),
    check: (calls) => {
      expect(calls.map((c) => c.fn)).toEqual(['addLiquidityETH']);
      const a = calls[0]!.args;
      expect([lc(a[0]), a[1], a[2], a[3], lc(a[4])]).toEqual([lc(A.sauceEvm), 100_000_000n, 99_000_000n, 178_000_000n, lc(HOT_EVM)]);
    },
  },
  {
    name: 'v1 remove on the SAUCE pair',
    method: LIQUIDITYOS_TOOLS.V1_REMOVE_LIQUIDITY,
    args: { pair: 'v1:156', lpAmount: '1000000', minToken: '9900000', minHbar: '17800000', slippageBps: 100, deadline: DEADLINE },
    spec: v1RemoveTokenCall('v1:156', { lpAmount: 1_000_000n, minToken: 9_900_000n, minHbar: 17_800_000n, recipient: HOT_EVM, deadline: D }),
    check: (calls) => {
      expect(calls.map((c) => c.fn)).toEqual(['removeLiquidityETH']);
      expect([lc(calls[0]!.args[0]), calls[0]!.args[1], calls[0]!.args[2], calls[0]!.args[3]]).toEqual([lc(A.sauceEvm), 1_000_000n, 9_900_000n, 17_800_000n]);
    },
  },
  {
    name: 'farm deposit (MasterChef deposit(pid 0, amount), payable = deposit fee)',
    method: LIQUIDITYOS_TOOLS.FARM_DEPOSIT,
    args: { pair: 'v1:156', amount: '123456', feePayTinybar: '571200001' },
    spec: farmDepositCall({ pid: 0, amount: 123_456n, feeTinybar: 571_200_001n }),
    check: (calls) => {
      expect(calls.map((c) => c.fn)).toEqual(['deposit']);
      expect([calls[0]!.args[0], calls[0]!.args[1]]).toEqual([0n, 123_456n]);
    },
  },
  {
    name: 'farm withdraw (pid 3 for the USDC pair)',
    method: LIQUIDITYOS_TOOLS.FARM_WITHDRAW,
    args: { pair: 'v1:160', amount: '5000' },
    spec: farmWithdrawCall({ pid: 3, amount: 5000n }),
    check: (calls) => {
      expect(calls.map((c) => c.fn)).toEqual(['withdraw']);
      expect([calls[0]!.args[0], calls[0]!.args[1]]).toEqual([3n, 5000n]);
    },
  },
];

describe('dry run (RETURN_BYTES) of the earning-mode tool inputs', () => {
  it('the plugin lists the new write tools (and every write tool is covered by the policy hook default)', () => {
    const tools = toolsFor();
    for (const m of [LIQUIDITYOS_TOOLS.FARM_DEPOSIT, LIQUIDITYOS_TOOLS.FARM_WITHDRAW, LIQUIDITYOS_TOOLS.HTS_ASSOCIATE_TOKEN, LIQUIDITYOS_TOOLS.HEDERA_STAKE_ACCOUNT]) {
      expect(tools.get(m)?.toolType).toBe('transaction');
      expect(WRITE_TOOL_METHODS).toContain(m);
      expect(new LiquidityOsPolicy({ policy: DEFAULT_POLICY, hotEvm: HOT_EVM }).relevantTools).toContain(m);
      expect(() => z.toJSONSchema(tools.get(m)!.parameters)).not.toThrow();
    }
  });

  for (const c of dryCases) {
    it(`${c.name}: byte-identical to the shared encoder`, async () => {
      const r = await toolsFor().get(c.method)!.execute(client, dryCtx(), c.args);
      expect(r.status, JSON.stringify(r)).toBe('SUCCESS');
      const ce = Transaction.fromBytes(r.bytes as Uint8Array) as ContractExecuteTransaction;
      expect(ce).toBeInstanceOf(ContractExecuteTransaction);
      expect(ce.contractId?.toString()).toBe(c.spec.contractId);
      expect(ce.gas?.toNumber()).toBe(c.spec.gas);
      expect(ce.payableAmount ? ce.payableAmount.toTinybars().toString() : '0').toBe(c.spec.payableTinybar.toString());
      const data = hexlify(ce.functionParameters!);
      expect(data).toBe(c.spec.data);
      const d = decodeSaucerCalls(c.spec.contractId, data);
      expect(d.reasons).toEqual([]);
      c.check(d.calls);
      // and the policy hook finds nothing to block (no false positives)
      expect(inspectTransaction(ce, { checks: { contractIds: [], minOutsPositive: true, slippageBps: 50 } }, { policy: DEFAULT_POLICY, hotEvm: HOT_EVM, hotId: HOT_ID })).toEqual([]);
    });
  }

  it('pool-2 mint pays mint fee + amount0 (HBAR); pool-9 mint unchanged (fee + amount1)', () => {
    const args = { tickLower: -60, tickUpper: 60, amount0Desired: 7n, amount1Desired: 11n, amount0Min: 0n, amount1Min: 0n, recipient: HOT_EVM, deadline: D, feePayTinybar: 100n };
    expect(v2MintCall(args, A, 'v2:2').payableTinybar).toBe(107n);
    expect(v2MintCall(args).payableTinybar).toBe(111n);
    expect(v2MintCall(args, A, 'v2:9')).toEqual(v2MintCall(args));
    expect(P2).toMatchObject({ token0Evm: A.whbarEvm, token1Evm: A.sauceEvm, hbarIndex: 0, tokenId: A.sauceId });
  });

  it('backward compatible: v1:160 via tokenAmount aliases gives the same bytes as usdcAmount; omitted pool = the pool-9 twin', async () => {
    const tools = toolsFor();
    const base = { minHbar: '990000000', hbarPayTinybar: '1010000000', slippageBps: 100, deadline: DEADLINE };
    const a = await tools.get(LIQUIDITYOS_TOOLS.V1_ADD_LIQUIDITY)!.execute(client, dryCtx(), { ...base, usdcAmount: '20000000', minUsdc: '19800000' });
    const b = await tools.get(LIQUIDITYOS_TOOLS.V1_ADD_LIQUIDITY)!.execute(client, dryCtx(), { ...base, pair: 'v1:160', tokenAmount: '20000000', minToken: '19800000' });
    const data = (r: { bytes: Uint8Array }) => hexlify((Transaction.fromBytes(r.bytes) as ContractExecuteTransaction).functionParameters!);
    expect(data(a)).toBe(data(b));
    expect(data(a)).toBe(v1AddCall({ usdc: 20_000_000n, minUsdc: 19_800_000n, minHbar: 990_000_000n, hbarPayTinybar: 1_010_000_000n, recipient: HOT_EVM, deadline: D }).data);
    const m1 = { tickLower: 38_760, tickUpper: 39_840, amount0Desired: '1', amount1Desired: '1', amount0Min: '0', amount1Min: '0', feePayTinybar: '1', slippageBps: 0, deadline: DEADLINE };
    const x = await tools.get(LIQUIDITYOS_TOOLS.V2_MINT)!.execute(client, dryCtx(), m1);
    const y = await tools.get(LIQUIDITYOS_TOOLS.V2_MINT)!.execute(client, dryCtx(), { ...m1, pool: 'v2:9' });
    expect(data(x)).toBe(data(y));
  });

  it('hts_associate_token: a TokenAssociateTransaction for the hot account and the allowlisted tokens only', async () => {
    const r = await toolsFor().get(LIQUIDITYOS_TOOLS.HTS_ASSOCIATE_TOKEN)!.execute(client, dryCtx(), { tokenIds: [A.sauceId, A.v1SauceLpToken] });
    expect(r.status).toBe('SUCCESS');
    const tx = Transaction.fromBytes(r.bytes) as TokenAssociateTransaction;
    expect(tx).toBeInstanceOf(TokenAssociateTransaction);
    expect(tx.accountId?.toString()).toBe(HOT_ID);
    expect(tx.tokenIds?.map(String)).toEqual([A.sauceId, A.v1SauceLpToken]);
    expect(inspectTransaction(tx, undefined, { policy: DEFAULT_POLICY, hotEvm: HOT_EVM, hotId: HOT_ID })).toEqual([]);
  });

  it('hedera_stake_account: an AccountUpdateTransaction that only sets stakedNodeId (+ declineReward false)', async () => {
    const r = await toolsFor().get(LIQUIDITYOS_TOOLS.HEDERA_STAKE_ACCOUNT)!.execute(client, dryCtx(), { nodeId: 3 });
    expect(r.status).toBe('SUCCESS');
    const tx = Transaction.fromBytes(r.bytes) as AccountUpdateTransaction;
    expect(tx).toBeInstanceOf(AccountUpdateTransaction);
    expect(tx.accountId?.toString()).toBe(HOT_ID);
    expect(tx.stakedNodeId?.toNumber()).toBe(3);
    expect(tx.declineStakingRewards).toBe(false);
    expect(tx.key).toBeNull();
    expect(tx.stakedAccountId).toBeNull();
    expect(inspectTransaction(tx, undefined, { policy: DEFAULT_POLICY, hotEvm: HOT_EVM, hotId: HOT_ID })).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------
// Tool rules
// ---------------------------------------------------------------------------------------------

async function expectRejected(tools: Map<string, Tool>, method: string, args: Record<string, unknown>, code: string): Promise<void> {
  const runner = new FakeRunner();
  const ctx: Context = { mode: AgentMode.CUSTOM_EXECUTE_TX, accountId: HOT_ID, transactionStrategy: new ExecutorStrategy(runner) };
  const r = await tools.get(method)!.execute(client, ctx, args);
  expect(r.raw.status, `${method} ${code}`).toBe('ERROR');
  expect(r.raw.error).toContain(code);
  expect(classifyToolResult(r).kind).toBe('failure');
  expect(runner.calls).toHaveLength(0);
}

describe('tool rules for the earning-mode tools', () => {
  it('association: WHBAR / 0.0.15057 / foreign tokens / another account are rejected', async () => {
    const t = toolsFor();
    const m = LIQUIDITYOS_TOOLS.HTS_ASSOCIATE_TOKEN;
    await expectRejected(t, m, { tokenIds: [A.whbarTokenId] }, 'FORBIDDEN_TOKEN');
    await expectRejected(t, m, { tokenIds: [FORBIDDEN] }, 'FORBIDDEN_TOKEN');
    await expectRejected(t, m, { tokenIds: ['0.0.424242'] }, 'TOKEN_NOT_ALLOWED');
    await expectRejected(t, m, { tokenIds: [A.sauceId], accountId: '0.0.1234' }, 'OWNER');
    await expectRejected(t, m, { tokenIds: [A.sauceId, A.sauceId] }, 'INVALID_INPUT');
  });

  it('staking: only the hot account and a registered node id', async () => {
    const t = toolsFor();
    await expectRejected(t, LIQUIDITYOS_TOOLS.HEDERA_STAKE_ACCOUNT, { nodeId: 99 }, 'STAKE_NODE_NOT_ALLOWED');
    await expectRejected(t, LIQUIDITYOS_TOOLS.HEDERA_STAKE_ACCOUNT, { nodeId: 0, accountId: '0.0.1234' }, 'OWNER');
    await expectRejected(toolsFor({ stakingNodeIds: [5] }), LIQUIDITYOS_TOOLS.HEDERA_STAKE_ACCOUNT, { nodeId: 0 }, 'STAKE_NODE_NOT_ALLOWED');
  });

  it('SAUCE swaps / V1 SAUCE pair need min-outs > 0; farm fee is capped; SAUCE allowances are bounded and per spender', async () => {
    const t = toolsFor();
    for (const direction of ['hbar->sauce', 'sauce->hbar'] as SwapDir[]) {
      for (const m of [LIQUIDITYOS_TOOLS.V2_SWAP_EXACT_IN, LIQUIDITYOS_TOOLS.V1_SWAP_EXACT_IN]) await expectRejected(t, m, { direction, amountIn: '1000', minOut: '0', slippageBps: 100 }, 'MIN_OUT_ZERO');
    }
    await expectRejected(t, LIQUIDITYOS_TOOLS.V1_REMOVE_LIQUIDITY, { pair: 'v1:156', lpAmount: '10', minToken: '0', minHbar: '5', slippageBps: 100 }, 'MIN_OUT_ZERO');
    await expectRejected(t, LIQUIDITYOS_TOOLS.V1_ADD_LIQUIDITY, { pair: 'v1:156', usdcAmount: '10', minUsdc: '9', minHbar: '5', hbarPayTinybar: '100', slippageBps: 100 }, 'INVALID_INPUT');
    await expectRejected(t, LIQUIDITYOS_TOOLS.V2_EXIT, { pool: 'v2:2', serial: 1, liquidity: '10', amount0Min: '0', amount1Min: '0', slippageBps: 100 }, 'MIN_OUT_ZERO');
    await expectRejected(t, LIQUIDITYOS_TOOLS.FARM_DEPOSIT, { pair: 'v1:156', amount: '1', feePayTinybar: (20n * 10n ** 8n + 1n).toString() }, 'FARM_FEE_CAP');
    await expectRejected(t, LIQUIDITYOS_TOOLS.FARM_DEPOSIT, { pair: 'v1:156', amount: '0', feePayTinybar: '1' }, 'INVALID_INPUT');
    await expectRejected(t, LIQUIDITYOS_TOOLS.HTS_TOKEN_ALLOWANCE, { tokenId: A.sauceId, spenderId: FORBIDDEN, amount: '1' }, 'FORBIDDEN_CONTRACT');
    await expectRejected(t, LIQUIDITYOS_TOOLS.HTS_TOKEN_ALLOWANCE, { tokenId: A.sauceId, spenderId: A.masterChefId, amount: '1' }, 'SPENDER_NOT_ALLOWED');
    await expectRejected(t, LIQUIDITYOS_TOOLS.HTS_TOKEN_ALLOWANCE, { tokenId: A.v1SauceLpToken, spenderId: A.npmId, amount: '1' }, 'SPENDER_NOT_ALLOWED');
    await expectRejected(toolsFor({ tokenBalance: async () => 100n }), LIQUIDITYOS_TOOLS.HTS_TOKEN_ALLOWANCE, { tokenId: A.sauceId, spenderId: A.routerV2Id, amount: '101' }, 'ALLOWANCE_CAP');
    // allowed: SAUCE → NPM / routers, LP → V1 router / MasterChef
    for (const [tokenId, spenderId] of [[A.sauceId, A.npmId], [A.sauceId, A.routerV1Id], [A.v1SauceLpToken, A.masterChefId], [A.v1LpToken, A.masterChefId]] as const) {
      const r = await t.get(LIQUIDITYOS_TOOLS.HTS_TOKEN_ALLOWANCE)!.execute(client, dryCtx(), { tokenId, spenderId, amount: '5' });
      expect(r.status, `${tokenId} → ${spenderId}`).toBe('SUCCESS');
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Policy hook on arbitrary (rogue) transactions
// ---------------------------------------------------------------------------------------------

class RogueTool extends BaseTransactionTool {
  override method = 'rogue';
  override name = 'rogue';
  override description = 'test-only tool that builds an arbitrary transaction';
  override parameters = z.object({});
  constructor(private readonly build: () => Transaction) {
    super();
  }
  override async normalizeParams() {
    return { kind: 'rogue', venue: 'rogue', checks: { contractIds: [], minOutsPositive: true, slippageBps: 0 }, intent: {} };
  }
  override async coreAction() {
    const tx = this.build();
    setActionMeta(tx, { method: this.method, kind: 'rogue', venue: 'rogue', intent: {} });
    return tx;
  }
  override async secondaryAction(tx: Transaction, c: Client, ctx: Context) {
    return handleTransaction(tx, c, ctx);
  }
}

const contractTx = (contractId: string, data: string, payable = 0n) => {
  const tx = new ContractExecuteTransaction().setContractId(ContractId.fromString(contractId)).setGas(1_000_000).setFunctionParameters(Uint8Array.from(Buffer.from(data.slice(2), 'hex')));
  if (payable > 0n) tx.setPayableAmount(Hbar.fromTinybars(payable.toString()));
  return tx;
};

describe('LiquidityOsPolicy blocks forbidden contracts / tokens, foreign recipients and accounts, zero minOut', () => {
  const policy = () => new LiquidityOsPolicy({ policy: DEFAULT_POLICY, hotEvm: HOT_EVM, hotId: HOT_ID, relevantTools: ['*'] });
  const run = async (tx: Transaction) => {
    const p = policy();
    const runner = new FakeRunner();
    const ctx: Context = { mode: AgentMode.CUSTOM_EXECUTE_TX, accountId: HOT_ID, transactionStrategy: new ExecutorStrategy(runner), hooks: [p] };
    const r = await new RogueTool(() => tx).execute(client, ctx, {});
    return { r, runner, reasons: p.blocks.at(-1)?.reasons.join(' ') ?? '' };
  };
  const foreign = '0x000000000000000000000000000000000000dEaD';
  const unknownToken = '0x0000000000000000000000000000000000424242';

  it.each([
    ['WHBAR contract call', () => contractTx(FORBIDDEN, '0x12345678'), 'FORBIDDEN_CONTRACT'],
    ['SAUCE exit paying a foreign recipient', () => contractTx(A.npmId, v2ExitCall({ serial: 1, liquidity: 10n, amount0Min: 1n, amount1Min: 1n, recipient: foreign, deadline: D }, A, 'v2:2').data), 'RECIPIENT'],
    ['SAUCE swap with minOut 0', () => contractTx(A.routerV2Id, v2SwapExactInCall({ direction: 'hbar->sauce', amountIn: 10n, minOut: 0n, recipient: HOT_EVM, deadline: D }).data), 'MIN_OUT_ZERO'],
    ['swap hop on an unregistered fee tier', () => {
      const path = solidityPacked(['address', 'uint24', 'address'], [A.whbarEvm, 500, A.sauceEvm]);
      return contractTx(A.routerV2Id, routerV2ExactInput(path));
    }, 'POOL_NOT_ALLOWED'],
    ['swap through an unknown token', () => contractTx(A.routerV1Id, routerV1Iface.encodeFunctionData('swapExactETHForTokens', [1n, [A.whbarEvm, unknownToken], HOT_EVM, D])), 'TOKEN_NOT_ALLOWED'],
    ['mint on an unregistered pool (USDC/SAUCE)', () => contractTx(A.npmId, npmIface.encodeFunctionData('multicall', [[npmIface.encodeFunctionData('mint', [{ token0: A.usdcEvm, token1: A.sauceEvm, fee: 3000, tickLower: -60, tickUpper: 60, amount0Desired: 1, amount1Desired: 1, amount0Min: 0, amount1Min: 0, recipient: HOT_EVM, deadline: D }])]])), 'POOL_NOT_ALLOWED'],
    ['MasterChef deposit to an unregistered pid', () => contractTx(A.masterChefId, masterChefIface.encodeFunctionData('deposit', [2, 1n]), 1n), 'FARM_NOT_ALLOWED'],
    ['MasterChef withdraw with HBAR attached', () => contractTx(A.masterChefId, masterChefIface.encodeFunctionData('withdraw', [0, 1n]), 5n), 'FARM_VALUE'],
    ['MasterChef deposit fee above the cap', () => contractTx(A.masterChefId, masterChefIface.encodeFunctionData('deposit', [0, 1n]), 30n * 10n ** 8n), 'FARM_FEE_CAP'],
    ['association for another account', () => new TokenAssociateTransaction().setAccountId('0.0.1234').setTokenIds([A.sauceId]), 'OWNER'],
    ['association of the WHBAR token', () => new TokenAssociateTransaction().setAccountId(HOT_ID).setTokenIds([A.whbarTokenId]), 'FORBIDDEN_TOKEN'],
    ['association of a foreign token', () => new TokenAssociateTransaction().setAccountId(HOT_ID).setTokenIds(['0.0.424242']), 'TOKEN_NOT_ALLOWED'],
    ['staking update of another account', () => new AccountUpdateTransaction().setAccountId('0.0.1234').setStakedNodeId(0), 'OWNER'],
    ['staking to an unknown node', () => new AccountUpdateTransaction().setAccountId(HOT_ID).setStakedNodeId(42), 'STAKE_NODE_NOT_ALLOWED'],
    ['account update changing the key', () => new AccountUpdateTransaction().setAccountId(HOT_ID).setStakedNodeId(0).setKey(PrivateKey.generateED25519().publicKey), 'ACCOUNT_UPDATE'],
    ['account update without staking', () => new AccountUpdateTransaction().setAccountId(HOT_ID).setAccountMemo('x'), 'INVALID_TX'],
    ['allowance of SAUCE to the WHBAR contract', () => new AccountAllowanceApproveTransaction().approveTokenAllowance(A.sauceId, HOT_ID, ContractId.fromString(FORBIDDEN), 1), 'FORBIDDEN_CONTRACT'],
  ] as Array<[string, () => Transaction, string]>)('%s → %s', async (_n, build, code) => {
    const { r, runner, reasons } = await run(build());
    expect(r.raw.status).toBe('ERROR');
    expect(runner.calls).toHaveLength(0);
    expect(reasons).toContain(code);
  });

  it('the same kinds of legitimate transactions pass', async () => {
    for (const tx of [
      new TokenAssociateTransaction().setAccountId(HOT_ID).setTokenIds([A.sauceId]),
      new AccountUpdateTransaction().setAccountId(HOT_ID).setStakedNodeId(0),
      contractTx(A.masterChefId, masterChefIface.encodeFunctionData('deposit', [0, 1n]), 571_200_001n),
      contractTx(A.masterChefId, masterChefIface.encodeFunctionData('withdraw', [3, 1n])),
    ]) {
      const { r, runner } = await run(tx);
      expect(r.raw.status).toBe('SUCCESS');
      expect(runner.calls).toHaveLength(1);
    }
  });
});

function routerV2ExactInput(path: string): string {
  return routerV2Iface.encodeFunctionData('exactInput', [{ path, recipient: HOT_EVM, deadline: D, amountIn: 10n, amountOutMinimum: 1n }]);
}
const pairIface = new Interface(['function getReserves() view returns (uint112,uint112,uint32)']);

// ---------------------------------------------------------------------------------------------
// PortfolioRail: the same transactions directly and through the Agent Kit route
// ---------------------------------------------------------------------------------------------

const SAUCE_PAIR_EVM = v1Twin('v1:156').evm;
const MC_EVM = longZero(A.masterChefId);

class FakeMirror {
  hbarTinybar = 1000n * 10n ** 8n;
  tokens = new Map<string, bigint>([
    [A.usdcId, 500n * 10n ** 6n],
    [A.sauceId, 10_000n * 10n ** 6n],
    [A.v1SauceLpToken, 5_000_000n],
    [A.v2LpNft, 0n],
  ]);
  allowances = new Map<string, bigint>();
  stakedNodeId: number | null = null;
  async get<T>(path: string): Promise<T> {
    const u = new URL(`https://mirror${path}`);
    if (u.pathname === `/accounts/${HOT_ID}`) {
      return { balance: { balance: Number(this.hbarTinybar), tokens: [...this.tokens].map(([token_id, b]) => ({ token_id, balance: Number(b) })) }, staked_node_id: this.stakedNodeId, decline_reward: false, pending_reward: 0 } as T;
    }
    if (u.pathname === `/accounts/${HOT_ID}/allowances/tokens`) {
      const amt = this.allowances.get(`${u.searchParams.get('token.id')}|${u.searchParams.get('spender.id')}`) ?? 0n;
      return { allowances: amt > 0n ? [{ amount: Number(amt), spender: u.searchParams.get('spender.id'), token_id: u.searchParams.get('token.id') }] : [] } as T;
    }
    if (u.pathname === `/accounts/${HOT_ID}/tokens`) {
      const t = u.searchParams.get('token.id')!;
      return { tokens: this.tokens.has(t) ? [{ token_id: t, balance: Number(this.tokens.get(t)) }] : [] } as T;
    }
    if (u.pathname.startsWith('/tokens/')) return { total_supply: '1000000000000' } as T;
    throw new Error(`FakeMirror: unexpected GET ${path}`);
  }
  async paginate<T>(path: string): Promise<T[]> {
    if (path.startsWith(`/accounts/${HOT_ID}/nfts`)) return [];
    throw new Error(`FakeMirror: unexpected paginate ${path}`);
  }
  async ethCall(to: string, data: string): Promise<string> {
    if (lc(to) === lc(longZero(A.quoterId))) return quoterIface.encodeFunctionResult('quoteExactInput', [46_000_000n, [], [], 0n]);
    if (lc(to) === lc(longZero(A.routerV1Id))) {
      const [amountIn] = routerV1Iface.decodeFunctionData('getAmountsOut', data);
      return routerV1Iface.encodeFunctionResult('getAmountsOut', [[amountIn as bigint, 55_000_000n]]);
    }
    if (lc(to) === lc(SAUCE_PAIR_EVM)) return pairIface.encodeFunctionResult('getReserves', [1_800_000_000_000n, 1_000_000_000_000n, 0]);
    if (lc(to) === lc(MC_EVM)) {
      const f = masterChefIface.parseTransaction({ data })!;
      if (f.name === 'depositFee') return masterChefIface.encodeFunctionResult('depositFee', [2_500_000_000n]);
      if (f.name === 'tinycentsToTinybars') return masterChefIface.encodeFunctionResult('tinycentsToTinybars', [560_000_000n]);
      if (f.name === 'userInfo') return masterChefIface.encodeFunctionResult('userInfo', [1_000_000n, 0n, 0n]);
    }
    if (lc(to) === lc(longZero(A.npmId))) {
      const inner = npmIface.decodeFunctionData('multicall', data)[0] as string[];
      const results = inner.map((c) => {
        const f = npmIface.parseTransaction({ data: c })!;
        if (f.name === 'decreaseLiquidity') return npmIface.encodeFunctionResult('decreaseLiquidity', [400_000_000n, 20_000_000n]);
        if (f.name === 'collect') return npmIface.encodeFunctionResult('collect', (f.args[0] as Result).amount0Max > 0n ? [400_000_000n, 0n] : [0n, 20_000_000n]);
        return '0x';
      });
      return npmIface.encodeFunctionResult('multicall', [results]);
    }
    throw new Error(`FakeMirror: unexpected eth_call to ${to}`);
  }
}

const fakeReads = (): RailReads => ({
  clPool: async () => {
    throw new Error('not used');
  },
  cpPool: async () => {
    throw new Error('not used');
  },
  mintFeeTinybar: async () => ({ tinybar: 107_000_000n }),
});

const MINT_RESULT = npmIface.encodeFunctionResult('multicall', [[npmIface.encodeFunctionResult('mint', [901n, 777n, 5n, 6n]), '0x']]);

class OfflineExecutor extends Executor {
  readonly sent: Transaction[] = [];
  constructor(db: DB, readonly fakeMirror: FakeMirror = new FakeMirror()) {
    super(db, client, AccountId.fromString(HOT_ID), PrivateKey.generateECDSA());
    Object.defineProperty(this, 'mirror', { value: fakeMirror as unknown as MirrorClient });
  }
  protected override async send(frozen: Transaction, accepted: () => void): Promise<string> {
    this.sent.push(frozen);
    accepted();
    return 'SUCCESS';
  }
  override async waitMirror(): Promise<{ result: string; fee: number; gasUsed?: number; callResult?: string } | null> {
    return { result: 'SUCCESS', fee: 12_345, gasUsed: 456_789, callResult: MINT_RESULT };
  }
}

function txFacts(tx: Transaction): Record<string, unknown> {
  const memo = tx.transactionMemo.replace(/:[0-9a-f]{8}$/, '');
  if (tx instanceof ContractExecuteTransaction) {
    return { type: 'contract', contractId: tx.contractId?.toString(), gas: tx.gas?.toString(), payable: tx.payableAmount ? tx.payableAmount.toTinybars().toString() : '0', data: hexlify(tx.functionParameters!), maxFee: tx.maxTransactionFee?.toTinybars().toString(), memo };
  }
  if (tx instanceof AccountAllowanceApproveTransaction) {
    return { type: 'allowance', tokens: tx.tokenApprovals.map((t) => [t.tokenId.toString(), t.spenderAccountId?.toString(), t.amount?.toString()]), nfts: tx.tokenNftApprovals.map((t) => [t.tokenId.toString(), t.serialNumbers?.map(String)]), memo };
  }
  if (tx instanceof TokenAssociateTransaction) return { type: 'associate', account: tx.accountId?.toString(), tokens: tx.tokenIds?.map(String), maxFee: tx.maxTransactionFee?.toTinybars().toString(), memo };
  if (tx instanceof AccountUpdateTransaction) return { type: 'account-update', account: tx.accountId?.toString(), node: tx.stakedNodeId?.toString(), decline: tx.declineStakingRewards, key: tx.key, maxFee: tx.maxTransactionFee?.toTinybars().toString(), memo };
  return { type: 'other' };
}

type ActionRow = { kind: string; venue: string; decision_id: string | null; params_json: string; status: string; result_json: string | null; tx_id: string | null };
const actionRows = (db: DB): ActionRow[] => db.prepare('SELECT * FROM actions ORDER BY rowid').all() as ActionRow[];

describe('PortfolioRail: identical transactions directly and through the Agent Kit route', () => {
  type Scenario = (r: PortfolioRail) => Promise<unknown>;
  const Q2 = { tickLower: -7020, tickUpper: -6840, liquidity: '123456', amount0Desired: 5_000_000_000n, amount1Desired: 2_400_000_000n, amount0Min: 4_950_000_000n, amount1Min: 2_376_000_000n };
  const scenarios: Record<string, Scenario> = {
    'associate SAUCE': (r) => r.associate([A.sauceId], 'earn-1:1'),
    'stake to node 0': (r) => r.stake(0, 'earn-1:1'),
    'v2 mint on the pool-2 twin (SAUCE allowance + mint)': (r) => r.v2Mint('v2:2', Q2, 'earn-1:1', { slippageBps: 100 }),
    'v2 exit on the pool-2 twin (simulated mins)': (r) => r.v2Exit('v2:2', 523, 777n, 'earn-1:1', 100),
    'v2 swap hbar->sauce': (r) => r.swap('v2', 'hbar->sauce', 1_000_000_000n, 45_540_000n, 'earn-1:1', 100),
    'v2 swap sauce->hbar (SAUCE allowance + swap)': (r) => r.swap('v2', 'sauce->hbar', 500_000_000n, 1_000_000_000n, 'earn-1:1', 100),
    'v1 swap hbar->sauce': (r) => r.swap('v1', 'hbar->sauce', 1_000_000_000n, 54_450_000n, 'earn-1:1', 100),
    'v1 swap sauce->hbar (SAUCE allowance + swap)': (r) => r.swap('v1', 'sauce->hbar', 500_000_000n, 1_000_000_000n, 'earn-1:1', 100),
    'v1 add on the SAUCE pair (allowance + add)': (r) => r.v1Add('v1:156', 100_000_000n, 100, 'earn-1:1'),
    'v1 remove on the SAUCE pair (LP allowance + remove)': (r) => r.v1Remove('v1:156', 1_000_000n, 100, 'earn-1:1'),
    'farm deposit (LP allowance → MasterChef + deposit with the fee)': (r) => r.farmDeposit('v1:156', 1_000_000n, 'earn-1:1'),
    'farm withdraw': (r) => r.farmWithdraw('v1:156', 1_000_000n, 'earn-1:1'),
  };

  for (const [name, scenario] of Object.entries(scenarios)) {
    it(name, async () => {
      const out = {} as Record<'direct' | 'agentkit', { exec: OfflineExecutor; db: DB; result: unknown; route?: AgentKitRoute }>;
      for (const via of ['direct', 'agentkit'] as const) {
        const db = memDb();
        const exec = new OfflineExecutor(db);
        const base = new PortfolioRail(new SaucerSwapRail(exec, HOT_ID, HOT_EVM, fakeReads()), A, undefined, 0);
        const route = via === 'agentkit' ? new AgentKitRoute({ exec, hotId: HOT_ID, hotEvm: HOT_EVM, policy: DEFAULT_POLICY }) : undefined;
        const rail = base.via(route);
        expect(rail.routeName).toBe(via);
        const result = await scenario(rail);
        out[via] = { exec, db, result, ...(route ? { route } : {}) };
      }
      const { direct, agentkit } = out;
      expect(direct.exec.sent.length).toBeGreaterThan(0);
      expect(agentkit.exec.sent.map(txFacts)).toEqual(direct.exec.sent.map(txFacts));
      const dRows = actionRows(direct.db);
      const aRows = actionRows(agentkit.db);
      expect(aRows.map((r) => [r.kind, r.venue, r.decision_id, r.status])).toEqual(dRows.map((r) => [r.kind, r.venue, r.decision_id, r.status]));
      dRows.forEach((d, i) => {
        expect(JSON.parse(aRows[i]!.params_json)).toMatchObject({ ...JSON.parse(d.params_json), via: 'agentkit' });
        expect(JSON.parse(aRows[i]!.result_json!).agentKit?.plugin).toBe(PLUGIN_NAME);
      });
      expect(agentkit.route!.policy.blocks).toEqual([]);
      const strip = (x: unknown) => JSON.parse(JSON.stringify(x, (k, v) => (['actionId', 'txId', 'mirrorTxId', 'hashscan'].includes(k) ? undefined : typeof v === 'bigint' ? v.toString() : v)));
      expect(strip(agentkit.result)).toEqual(strip(direct.result));
    });
  }

  it('the pool-2 exit uses the simulated amounts as mins (WHBAR = token0) and the farm deposit attaches the fee + 2%', async () => {
    const db = memDb();
    const exec = new OfflineExecutor(db);
    const rail = new PortfolioRail(new SaucerSwapRail(exec, HOT_ID, HOT_EVM, fakeReads()), A, undefined, 0);
    const x = await rail.v2Exit('v2:2', 1, 10n, 'd', 100);
    expect(x.expected).toEqual({ amount0: 400_000_000n, amount1: 20_000_000n });
    const exit = decodeSaucerCalls(A.npmId, hexlify((exec.sent[0] as ContractExecuteTransaction).functionParameters!)).calls;
    expect(exit.at(-1)!.args[0]).toBe(396_000_000n); // unwrap min = 99% of the HBAR (token0) amount
    await rail.farmDeposit('v1:156', 10n, 'd');
    const dep = exec.sent.at(-1) as ContractExecuteTransaction;
    expect(dep.payableAmount?.toTinybars().toString()).toBe(((560_000_000n * 102n) / 100n + 1n).toString());
    expect(await rail.farmStaked('v1:156')).toBe(1_000_000n);
    expect(await rail.farmStaked('v1:160')).toBe(1_000_000n);
  });

  it('the route refuses account operations for another account', async () => {
    const exec = new OfflineExecutor(memDb());
    const route = new AgentKitRoute({ exec, hotId: HOT_ID, hotEvm: HOT_EVM, policy: DEFAULT_POLICY });
    await expect(route.submit({ kind: 'token_associate', venue: 'hts', intent: {}, op: { op: 'token_associate', accountId: '0.0.1234', tokenIds: [A.sauceId] }, build: () => new TokenAssociateTransaction() })).rejects.toThrow(/acts for 0.0.1234/);
    expect(exec.sent).toHaveLength(0);
    expect(toolCallFor({ op: 'stake_account', accountId: HOT_ID, nodeId: 2, declineReward: false }, 'd1')).toEqual({ method: LIQUIDITYOS_TOOLS.HEDERA_STAKE_ACCOUNT, args: { nodeId: 2, declineReward: false, accountId: HOT_ID, decisionId: 'd1' } });
  });
});

describe('executePortfolioMirror via agentkit (offline executor)', () => {
  let dir = '';
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'lqos-earn-ak-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('setup plan: associate SAUCE → V1 HBAR→SAUCE swap (fresh quote) → stake, every transaction a plugin tool call', async () => {
    const db = memDb();
    const mirror = new FakeMirror();
    mirror.tokens.delete(A.sauceId);
    const exec = new OfflineExecutor(db, mirror);
    const rail = new PortfolioRail(new SaucerSwapRail(exec, HOT_ID, HOT_EVM, fakeReads()), A, undefined, 0);
    const plan = {
      steps: [
        { kind: 'associate', tokenIds: [A.sauceId] },
        { kind: 'swap', venue: 'v1', direction: 'hbar->sauce', amountIn: 50, expectedOut: 2750 },
        { kind: 'stake', nodeId: 0 },
      ],
      slippageBps: 100,
      gasReserveHbar: 25,
    } as unknown as PortfolioPlan;
    const file = join(dir, 'ev.jsonl');
    const res = await executePortfolioMirror(rail, plan, 'earn-setup-1', { via: 'agentkit', policy: DEFAULT_POLICY, evidenceFile: file });
    expect(res.status).toBe('executed');
    expect(res.via).toBe('agentkit');
    expect(exec.sent.map(txFacts).map((f) => f.type)).toEqual(['associate', 'contract', 'account-update']);
    const swap = exec.sent[1] as ContractExecuteTransaction;
    expect(swap.payableAmount?.toTinybars().toString()).toBe('5000000000');
    const call = decodeSaucerCalls(A.routerV1Id, hexlify(swap.functionParameters!)).calls[0]!;
    expect(call.fn).toBe('swapExactETHForTokens');
    expect(call.args[0]).toBe((55_000_000n * 9_900n) / 10_000n); // minOut from the fresh V1 quote
    const tools = actionRows(db).map((r) => JSON.parse(r.result_json!).agentKit?.tool);
    expect(tools).toEqual([LIQUIDITYOS_TOOLS.HTS_ASSOCIATE_TOKEN, LIQUIDITYOS_TOOLS.V1_SWAP_EXACT_IN, LIQUIDITYOS_TOOLS.HEDERA_STAKE_ACCOUNT]);
    const ev = readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(ev.map((r) => r.step)).toEqual(['mirror_associate', 'mirror_v1_swap_hbar_sauce', 'mirror_stake']);
    expect(ev.every((r) => r.via === 'agentkit' && r.decisionId === 'earn-setup-1')).toBe(true);
  });
});
