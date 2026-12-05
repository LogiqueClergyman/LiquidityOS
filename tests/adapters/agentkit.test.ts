/**
 * liquidityos-saucerswap Hedera Agent Kit plugin (src/adapters/agentkit). No network: RETURN_BYTES dry runs, an
 * offline Executor (real persisted-intent flow; only the network send and the mirror wait are faked) and fake
 * mirror / pool reads. Every number is synthetic.
 */
import {
  AbstractHook,
  AgentMode,
  BaseTransactionTool,
  classifyToolResult,
  handleTransaction,
  HederaAgentAPI,
  type Context,
  type IHederaMirrornodeService,
  type PostCoreActionParams,
  type PostParamsNormalizationParams,
  type PostSecondaryActionParams,
  type PreToolExecutionParams,
  type Tool,
} from '@hashgraph/hedera-agent-kit';
import {
  AccountAllowanceApproveTransaction,
  AccountId,
  Client,
  ContractExecuteTransaction,
  ContractId,
  Hbar,
  PrivateKey,
  Transaction,
  TransferTransaction,
} from '@hiero-ledger/sdk';
import { getAddress, hexlify, type Result } from 'ethers';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { ActionRecorderHook, decodeSaucerCalls, inspectTransaction, LiquidityOsPolicy } from '../../src/adapters/agentkit/hooks.ts';
import {
  createLiquidityOsTools,
  ExecutorStrategy,
  LIQUIDITYOS_TOOLS,
  liquidityOsPlugin,
  PLUGIN_NAME,
  QUERY_TOOL_METHODS,
  setActionMeta,
  WRITE_TOOL_METHODS,
  type LiquidityOsPluginOptions,
  type TxRunner,
} from '../../src/adapters/agentkit/plugin.ts';
import { AgentKitRoute, AgentKitToolError } from '../../src/adapters/agentkit/route.ts';
import { v3 } from '../../src/engine/uniswap.ts';
import { executeMirror, sForTestnetTick, type RailPlan } from '../../src/exec/mirror.ts';
import { Executor, type RunOptions, type TxOutcome } from '../../src/exec/tx.ts';
import type { MirrorClient } from '../../src/lib/mirror.ts';
import { DEFAULT_POLICY, policyConfig } from '../../src/policy/config.ts';
import type { DB } from '../../src/store/db.ts';
import type { ClPoolState, CpPoolState } from '../../src/types.ts';
import {
  longZero,
  MAX_U128,
  npmIface,
  poolV2Iface,
  quoterIface,
  TESTNET_SAUCER as A,
  v1AddCall,
  v1RemoveCall,
  v1SwapExactInCall,
  v2BurnCall,
  v2ExitCall,
  v2MintCall,
  v2Path,
  v2SwapExactInCall,
} from '../../src/venues/saucerswap-calls.ts';
import { SaucerSwapRail, type RailReads } from '../../src/venues/saucerswap.ts';
import { memDb } from '../live/fakes.ts';

const HOT_ID = '0.0.7777';
const HOT_EVM = '0x00000000000000000000000000000000abcdef01';
const NOW_MS = 1_796_428_800_000;
const NOW_SEC = NOW_MS / 1000;
const DEADLINE = NOW_SEC + 600;
const FORBIDDEN = '0.0.15057';

const client = Client.forTestnet(); // no operator: nothing can be signed by the kit itself
afterAll(() => client.close());

const lc = (x: unknown) => String(x).toLowerCase();
const opts = (over: Partial<LiquidityOsPluginOptions> = {}): LiquidityOsPluginOptions => ({ hotId: HOT_ID, hotEvm: HOT_EVM, now: () => NOW_MS, tokenBalance: async () => 10n ** 12n, ...over });
const toolsFor = (over: Partial<LiquidityOsPluginOptions> = {}): Map<string, Tool> => new Map(createLiquidityOsTools(opts(over)).map((t) => [t.method, t]));
const dryCtx = (hooks: AbstractHook[] = []): Context => ({ mode: AgentMode.RETURN_BYTES, accountId: HOT_ID, hooks });

// ---------------------------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------------------------

/** Records every lifecycle stage it sees. */
class StageHook extends AbstractHook {
  name = 'StageHook';
  description = 'records stages (test)';
  relevantTools = ['*'];
  stages: string[] = [];
  override async preToolExecutionHook(_p: PreToolExecutionParams, method: string) {
    if (this.appliesToMethod(method)) this.stages.push('pre');
  }
  override async postParamsNormalizationHook(_p: PostParamsNormalizationParams, method: string) {
    if (this.appliesToMethod(method)) this.stages.push('postNorm');
  }
  override async postCoreActionHook(p: PostCoreActionParams, method: string) {
    // (SDK class names are minified: compare with instanceof, never constructor.name)
    if (this.appliesToMethod(method)) this.stages.push(`postCore:${p.coreActionResult instanceof ContractExecuteTransaction ? 'ContractExecuteTransaction' : typeof p.coreActionResult}`);
  }
  override async postToolExecutionHook(_p: PostSecondaryActionParams, method: string) {
    if (this.appliesToMethod(method)) this.stages.push('post');
  }
}

/** A TxRunner that records calls and never submits. */
class FakeRunner implements TxRunner {
  calls: Array<{ kind: string; venue: string; params: unknown; tx: Transaction; decisionId?: string }> = [];
  constructor(private readonly behaviour: 'ok' | 'throw-before' | 'throw-after' = 'ok') {}
  async run(kind: string, venue: string, params: unknown, tx: Transaction, decisionId?: string, o?: RunOptions): Promise<TxOutcome> {
    this.calls.push({ kind, venue, params, tx, ...(decisionId ? { decisionId } : {}) });
    if (this.behaviour === 'throw-before') throw new Error('freeze failed');
    o?.onSubmitting?.({ actionId: 'act-1', txId: `${HOT_ID}@${NOW_SEC}.000000001` });
    if (this.behaviour === 'throw-after') throw new Error('tx outcome unknown: socket hang up');
    return { actionId: 'act-1', txId: `${HOT_ID}@${NOW_SEC}.000000001`, mirrorTxId: `${HOT_ID}-${NOW_SEC}-000000001`, status: 'SUCCESS', gasUsed: 1, feeTinybar: 2, hashscan: 'https://hashscan.io/testnet/transaction/x' };
  }
}

/** Mirror-node fake covering what the rail reads. */
class FakeMirror {
  hbarTinybar = 1000n * 10n ** 8n;
  usdc = 500n * 10n ** 6n;
  v1Lp = 5_000_000n;
  serials: number[] = [];
  allowances = new Map<string, bigint>(); // `${token}|${spender}`
  quoteOut = 19_500_000n;
  async get<T>(path: string): Promise<T> {
    const u = new URL(`https://mirror${path}`);
    if (u.pathname === `/accounts/${HOT_ID}`) {
      return { balance: { balance: Number(this.hbarTinybar), tokens: [{ token_id: A.usdcId, balance: Number(this.usdc) }, { token_id: A.v1LpToken, balance: Number(this.v1Lp) }] } } as T;
    }
    if (u.pathname === `/accounts/${HOT_ID}/allowances/tokens`) {
      const amt = this.allowances.get(`${u.searchParams.get('token.id')}|${u.searchParams.get('spender.id')}`) ?? 0n;
      return { allowances: amt > 0n ? [{ amount: Number(amt), spender: u.searchParams.get('spender.id'), token_id: u.searchParams.get('token.id') }] : [] } as T;
    }
    if (u.pathname === `/accounts/${HOT_ID}/tokens`) {
      const t = u.searchParams.get('token.id');
      return { tokens: t === A.v1LpToken ? [{ token_id: t, balance: Number(this.v1Lp) }] : [] } as T;
    }
    throw new Error(`FakeMirror: unexpected GET ${path}`);
  }
  async paginate<T>(path: string, key: string): Promise<T[]> {
    if (key === 'nfts' && path.startsWith(`/accounts/${HOT_ID}/nfts`)) return this.serials.map((s) => ({ serial_number: s })) as T[];
    throw new Error(`FakeMirror: unexpected paginate ${path}`);
  }
  async ethCall(to: string, data: string): Promise<string> {
    if (lc(to) === lc(longZero(A.quoterId))) return quoterIface.encodeFunctionResult('quoteExactInput', [this.quoteOut, [], [], 0n]);
    if (lc(to) === lc(longZero(A.npmId))) {
      const inner = npmIface.decodeFunctionData('multicall', data)[0] as string[];
      const results = inner.map((c) => {
        const f = npmIface.parseTransaction({ data: c })!;
        if (f.name === 'decreaseLiquidity') return npmIface.encodeFunctionResult('decreaseLiquidity', [900_000n, 290_000_000n]);
        if (f.name === 'collect') return npmIface.encodeFunctionResult('collect', (f.args[0] as Result).amount0Max > 0n ? [1_000_000n, 0n] : [0n, 300_000_000n]);
        return '0x';
      });
      return npmIface.encodeFunctionResult('multicall', [results]);
    }
    throw new Error(`FakeMirror: unexpected eth_call to ${to}`);
  }
}

const POOL_TICK = 39_300;
const fakeReads = (): RailReads => ({
  async clPool(): Promise<ClPoolState> {
    return {
      network: 'testnet',
      poolId: A.poolV2Id,
      evm: A.poolV2Evm,
      token0: A.usdcEvm,
      token1: A.whbarEvm,
      decimals0: 6,
      decimals1: 8,
      fee: 3000,
      tickSpacing: 60,
      lpShare: 5 / 6,
      tick: POOL_TICK,
      sqrtPriceX96: v3.TickMath.getSqrtRatioAtTick(POOL_TICK).toString(),
      liquidity: '1000000000000',
      priceUsdPerHbar: sForTestnetTick(POOL_TICK),
      fetchedAt: 0,
    };
  },
  async cpPool(): Promise<CpPoolState> {
    return { network: 'testnet', poolId: '0.0.2661044', evm: '0x87', token0: A.usdcEvm, token1: A.whbarEvm, decimals0: 6, decimals1: 8, reserve0: '100000000000', reserve1: '5000000000000', totalSupply: '2000000000', priceUsdPerHbar: 2, feeRate: 0.003, lpShare: 5 / 6, fetchedAt: 0 };
  },
  async mintFeeTinybar() {
    return { tinybar: 107_000_000n };
  },
});

const MINT_RESULT = npmIface.encodeFunctionResult('multicall', [[npmIface.encodeFunctionResult('mint', [523n, 777n, 5n, 6n]), '0x']]);

/** The real Executor (intent row, tx id, freeze, sign, stored bytes) with the network send and mirror wait faked. */
class OfflineExecutor extends Executor {
  readonly sent: Transaction[] = [];
  sendError: Error | null = null;
  mirrorKnows = true;
  constructor(db: DB, readonly fakeMirror: FakeMirror = new FakeMirror()) {
    super(db, client, AccountId.fromString(HOT_ID), PrivateKey.generateECDSA());
    Object.defineProperty(this, 'mirror', { value: fakeMirror as unknown as MirrorClient });
  }
  protected override async send(frozen: Transaction, accepted: () => void): Promise<string> {
    this.sent.push(frozen);
    if (this.sendError) throw this.sendError;
    accepted();
    return 'SUCCESS';
  }
  override async waitMirror(): Promise<{ result: string; fee: number; gasUsed?: number; callResult?: string } | null> {
    return this.mirrorKnows ? { result: 'SUCCESS', fee: 12_345, gasUsed: 456_789, callResult: MINT_RESULT } : null;
  }
}

function txFacts(tx: Transaction): Record<string, unknown> {
  if (tx instanceof ContractExecuteTransaction) {
    return {
      type: 'contract',
      contractId: tx.contractId?.toString(),
      gas: tx.gas?.toString(),
      payable: tx.payableAmount ? tx.payableAmount.toTinybars().toString() : '0',
      data: tx.functionParameters ? hexlify(tx.functionParameters) : null,
      maxFee: tx.maxTransactionFee?.toTinybars().toString(),
      memo: tx.transactionMemo.replace(/:[0-9a-f]{8}$/, ''),
    };
  }
  if (tx instanceof AccountAllowanceApproveTransaction) {
    return {
      type: 'allowance',
      tokens: tx.tokenApprovals.map((t) => ({ token: t.tokenId.toString(), spender: t.spenderAccountId?.toString(), owner: t.ownerAccountId?.toString(), amount: t.amount?.toString() })),
      nfts: tx.tokenNftApprovals.map((t) => ({ token: t.tokenId.toString(), spender: t.spenderAccountId?.toString(), owner: t.ownerAccountId?.toString(), serials: t.serialNumbers?.map(String), all: t.allSerials })),
      memo: tx.transactionMemo.replace(/:[0-9a-f]{8}$/, ''),
    };
  }
  return { type: tx.constructor.name };
}

type ActionRow = { id: string; kind: string; venue: string; decision_id: string | null; params_json: string; tx_id: string | null; signed_bytes_hex: string | null; status: string; result_json: string | null };
const actionRows = (db: DB): ActionRow[] => db.prepare('SELECT * FROM actions ORDER BY rowid').all() as ActionRow[];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW_MS);
  vi.spyOn(console, 'error').mockImplementation(() => {}); // BaseTool.handleError logs every ERROR result
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------------------------
// Plugin shape
// ---------------------------------------------------------------------------------------------

describe('plugin', () => {
  it('liquidityos-saucerswap exposes typed write (transaction) and query tools', () => {
    const plugin = liquidityOsPlugin(opts());
    expect(plugin.name).toBe(PLUGIN_NAME);
    expect(PLUGIN_NAME).toBe('liquidityos-saucerswap');
    const tools = plugin.tools({});
    const by = new Map(tools.map((t) => [t.method, t]));
    for (const m of WRITE_TOOL_METHODS) expect(by.get(m)?.toolType).toBe('transaction');
    for (const m of QUERY_TOOL_METHODS) expect(by.get(m)?.toolType).toBe('query');
    expect([...by.keys()].sort()).toEqual(
      [
        // earning mode (research/12 §9): MasterChef farms, HTS association, native staking
        'hedera_stake_account',
        'hts_associate_token',
        'saucerswap_farm_deposit',
        'saucerswap_farm_withdraw',
        'hts_token_allowance',
        'saucerswap_v1_add_liquidity',
        'saucerswap_v1_remove_liquidity',
        'saucerswap_v1_swap_exact_in',
        'saucerswap_v2_burn',
        'saucerswap_v2_exit',
        'saucerswap_v2_mint',
        'saucerswap_v2_pool_state',
        'saucerswap_v2_positions',
        'saucerswap_v2_swap_exact_in',
      ].sort(),
    );
    // Parameter schemas are JSON-schema friendly (strings for base units): usable by an LLM toolkit as well.
    for (const t of tools) expect(() => z.toJSONSchema(t.parameters)).not.toThrow();
  });
});

// ---------------------------------------------------------------------------------------------
// Hooks fire on direct calls
// ---------------------------------------------------------------------------------------------

describe('hooks fire on direct tool.execute calls', () => {
  it('all four stages, for a write tool (RETURN_BYTES dry run) and a query tool', async () => {
    const tools = toolsFor({
      reader: {
        poolState: async () => ({ poolId: A.poolV2Id, poolEvm: A.poolV2Evm, token0: A.usdcEvm, token1: A.whbarEvm, fee: 3000, tickSpacing: 60, tick: 1, sqrtPriceX96: '1', liquidity: '2', priceUsdcPerHbar: 2 }),
        positions: async () => [],
      },
    });
    const hook = new StageHook();
    const r = await tools.get(LIQUIDITYOS_TOOLS.V2_BURN)!.execute(client, dryCtx([hook]), { serial: 523 });
    expect(r.bytes).toBeInstanceOf(Uint8Array);
    expect(hook.stages).toEqual(['pre', 'postNorm', 'postCore:ContractExecuteTransaction', 'post']);

    hook.stages = [];
    const q = await tools.get(LIQUIDITYOS_TOOLS.V2_POOL_STATE)!.execute(client, dryCtx([hook]), {});
    expect(q.raw.tick).toBe(1);
    expect(hook.stages).toEqual(['pre', 'postNorm', 'postCore:object', 'post']);
  });

  it('nothing fires when the context has no hooks (the kit reads context.hooks only)', async () => {
    const hook = new StageHook();
    await toolsFor().get(LIQUIDITYOS_TOOLS.V2_BURN)!.execute(client, { mode: AgentMode.RETURN_BYTES, accountId: HOT_ID }, { serial: 1 });
    expect(hook.stages).toEqual([]);
  });

  it('direct calls skip schema validation, so each tool parses its own input', async () => {
    const runner = new FakeRunner();
    const ctx: Context = { mode: AgentMode.CUSTOM_EXECUTE_TX, accountId: HOT_ID, transactionStrategy: new ExecutorStrategy(runner) };
    const r = await toolsFor().get(LIQUIDITYOS_TOOLS.V2_SWAP_EXACT_IN)!.execute(client, ctx, { direction: 'hbar->usdc', amountIn: -5, minOut: '1', slippageBps: 50 });
    expect(r.raw.status).toBe('ERROR');
    expect(runner.calls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------------------------
// Dry run of every write tool
// ---------------------------------------------------------------------------------------------

interface DryCase {
  method: string;
  args: Record<string, unknown>;
  spec: { contractId: string; data: string; gas: number; payableTinybar: bigint };
  check: (d: { fn: string; args: Result }[]) => void;
}

const D = BigInt(DEADLINE);
const dryCases: DryCase[] = [
  {
    method: LIQUIDITYOS_TOOLS.V2_MINT,
    args: { tickLower: 38_760, tickUpper: 39_840, amount0Desired: '100000000', amount1Desired: '5000000000', amount0Min: '99000000', amount1Min: '4950000000', feePayTinybar: '110210001', slippageBps: 100, deadline: DEADLINE },
    spec: v2MintCall({ tickLower: 38_760, tickUpper: 39_840, amount0Desired: 100_000_000n, amount1Desired: 5_000_000_000n, amount0Min: 99_000_000n, amount1Min: 4_950_000_000n, recipient: HOT_EVM, deadline: D, feePayTinybar: 110_210_001n }),
    check: (calls) => {
      expect(calls.map((c) => c.fn)).toEqual(['mint', 'refundETH']);
      const m = calls[0]!.args[0] as Result;
      expect([lc(m.token0), lc(m.token1), Number(m.fee), Number(m.tickLower), Number(m.tickUpper)]).toEqual([lc(A.usdcEvm), lc(A.whbarEvm), 3000, 38_760, 39_840]);
      expect([m.amount0Desired, m.amount1Desired, m.amount0Min, m.amount1Min, m.deadline]).toEqual([100_000_000n, 5_000_000_000n, 99_000_000n, 4_950_000_000n, D]);
      expect(lc(m.recipient)).toBe(lc(HOT_EVM));
    },
  },
  {
    method: LIQUIDITYOS_TOOLS.V2_EXIT,
    args: { serial: 523, liquidity: '777', amount0Min: '990000', amount1Min: '297000000', slippageBps: 100, deadline: DEADLINE },
    spec: v2ExitCall({ serial: 523, liquidity: 777n, amount0Min: 990_000n, amount1Min: 297_000_000n, recipient: HOT_EVM, deadline: D }),
    check: (calls) => {
      expect(calls.map((c) => c.fn)).toEqual(['decreaseLiquidity', 'collect', 'collect', 'unwrapWHBAR']);
      const dec = calls[0]!.args[0] as Result;
      expect([dec.tokenSN, dec.liquidity, dec.amount0Min, dec.amount1Min, dec.deadline]).toEqual([523n, 777n, 990_000n, 297_000_000n, D]);
      const c0 = calls[1]!.args[0] as Result;
      const c1 = calls[2]!.args[0] as Result;
      expect([lc(c0.recipient), c0.amount0Max, c0.amount1Max]).toEqual([lc(HOT_EVM), MAX_U128, 0n]);
      expect([lc(c1.recipient), c1.amount0Max, c1.amount1Max]).toEqual([lc(longZero(A.npmId)), 0n, MAX_U128]);
      expect([calls[3]!.args[0], lc(calls[3]!.args[1])]).toEqual([297_000_000n, lc(HOT_EVM)]);
    },
  },
  {
    method: LIQUIDITYOS_TOOLS.V2_BURN,
    args: { serial: 523 },
    spec: v2BurnCall(523),
    check: (calls) => {
      expect(calls.map((c) => c.fn)).toEqual(['burn']);
      expect(calls[0]!.args[0]).toBe(523n);
    },
  },
  {
    method: LIQUIDITYOS_TOOLS.V2_SWAP_EXACT_IN,
    args: { direction: 'hbar->usdc', amountIn: '1000000000', minOut: '19305000', slippageBps: 100, deadline: DEADLINE },
    spec: v2SwapExactInCall({ direction: 'hbar->usdc', amountIn: 1_000_000_000n, minOut: 19_305_000n, recipient: HOT_EVM, deadline: D }),
    check: (calls) => {
      expect(calls.map((c) => c.fn)).toEqual(['exactInput', 'refundETH']);
      const p = calls[0]!.args[0] as Result;
      expect([p.path, lc(p.recipient), p.deadline, p.amountIn, p.amountOutMinimum]).toEqual([v2Path('hbar->usdc'), lc(HOT_EVM), D, 1_000_000_000n, 19_305_000n]);
    },
  },
  {
    method: LIQUIDITYOS_TOOLS.V2_SWAP_EXACT_IN,
    args: { direction: 'usdc->hbar', amountIn: '20000000', minOut: '990000000', slippageBps: 100, deadline: DEADLINE },
    spec: v2SwapExactInCall({ direction: 'usdc->hbar', amountIn: 20_000_000n, minOut: 990_000_000n, recipient: HOT_EVM, deadline: D }),
    check: (calls) => {
      expect(calls.map((c) => c.fn)).toEqual(['exactInput', 'unwrapWHBAR']);
      const p = calls[0]!.args[0] as Result;
      expect([p.path, lc(p.recipient), p.amountIn, p.amountOutMinimum]).toEqual([v2Path('usdc->hbar'), lc(longZero(A.routerV2Id)), 20_000_000n, 990_000_000n]);
      expect([calls[1]!.args[0], lc(calls[1]!.args[1])]).toEqual([990_000_000n, lc(HOT_EVM)]);
    },
  },
  {
    method: LIQUIDITYOS_TOOLS.V1_SWAP_EXACT_IN,
    args: { direction: 'hbar->usdc', amountIn: '1000000000', minOut: '19000000', slippageBps: 50, deadline: DEADLINE },
    spec: v1SwapExactInCall({ direction: 'hbar->usdc', amountIn: 1_000_000_000n, minOut: 19_000_000n, recipient: HOT_EVM, deadline: D }),
    check: (calls) => {
      expect(calls.map((c) => c.fn)).toEqual(['swapExactETHForTokens']);
      const a = calls[0]!.args;
      expect([a[0], (a[1] as string[]).map(lc), lc(a[2]), a[3]]).toEqual([19_000_000n, [lc(A.whbarEvm), lc(A.usdcEvm)], lc(HOT_EVM), D]);
    },
  },
  {
    method: LIQUIDITYOS_TOOLS.V1_SWAP_EXACT_IN,
    args: { direction: 'usdc->hbar', amountIn: '20000000', minOut: '990000000', slippageBps: 50, deadline: DEADLINE },
    spec: v1SwapExactInCall({ direction: 'usdc->hbar', amountIn: 20_000_000n, minOut: 990_000_000n, recipient: HOT_EVM, deadline: D }),
    check: (calls) => {
      expect(calls.map((c) => c.fn)).toEqual(['swapExactTokensForETH']);
      const a = calls[0]!.args;
      expect([a[0], a[1], (a[2] as string[]).map(lc), lc(a[3]), a[4]]).toEqual([20_000_000n, 990_000_000n, [lc(A.usdcEvm), lc(A.whbarEvm)], lc(HOT_EVM), D]);
    },
  },
  {
    method: LIQUIDITYOS_TOOLS.V1_ADD_LIQUIDITY,
    args: { usdcAmount: '20000000', minUsdc: '19800000', minHbar: '990000000', hbarPayTinybar: '1010000000', slippageBps: 100, deadline: DEADLINE },
    spec: v1AddCall({ usdc: 20_000_000n, minUsdc: 19_800_000n, minHbar: 990_000_000n, hbarPayTinybar: 1_010_000_000n, recipient: HOT_EVM, deadline: D }),
    check: (calls) => {
      expect(calls.map((c) => c.fn)).toEqual(['addLiquidityETH']);
      const a = calls[0]!.args;
      expect([lc(a[0]), a[1], a[2], a[3], lc(a[4]), a[5]]).toEqual([lc(A.usdcEvm), 20_000_000n, 19_800_000n, 990_000_000n, lc(HOT_EVM), D]);
    },
  },
  {
    method: LIQUIDITYOS_TOOLS.V1_REMOVE_LIQUIDITY,
    args: { lpAmount: '1000000', minUsdc: '49500000', minHbar: '2475000000', slippageBps: 100, deadline: DEADLINE },
    spec: v1RemoveCall({ lpAmount: 1_000_000n, minUsdc: 49_500_000n, minHbar: 2_475_000_000n, recipient: HOT_EVM, deadline: D }),
    check: (calls) => {
      expect(calls.map((c) => c.fn)).toEqual(['removeLiquidityETH']);
      const a = calls[0]!.args;
      expect([lc(a[0]), a[1], a[2], a[3], lc(a[4]), a[5]]).toEqual([lc(A.usdcEvm), 1_000_000n, 49_500_000n, 2_475_000_000n, lc(HOT_EVM), D]);
    },
  },
];

describe('dry run (RETURN_BYTES) of every write tool', () => {
  for (const c of dryCases) {
    it(`${c.method}${c.args.direction ? ` ${String(c.args.direction)}` : ''}: the expected ContractExecuteTransaction`, async () => {
      const r = await toolsFor().get(c.method)!.execute(client, dryCtx(), c.args);
      expect(r.status).toBe('SUCCESS');
      expect(r.type).toBe('ContractExecuteTransaction');
      const tx = Transaction.fromBytes(r.bytes as Uint8Array);
      expect(tx).toBeInstanceOf(ContractExecuteTransaction);
      const ce = tx as ContractExecuteTransaction;
      expect(ce.contractId?.toString()).toBe(c.spec.contractId);
      expect(ce.gas?.toNumber()).toBe(c.spec.gas);
      expect(ce.payableAmount ? ce.payableAmount.toTinybars().toString() : '0').toBe(c.spec.payableTinybar.toString());
      expect(ce.maxTransactionFee?.toTinybars().toString()).toBe(new Hbar(15).toTinybars().toString());
      expect(ce.transactionId?.accountId?.toString()).toBe(HOT_ID);
      // Byte-identical to the shared encoder SaucerSwapRail uses (and decodes to the intended arguments).
      const data = hexlify(ce.functionParameters!);
      expect(data).toBe(c.spec.data);
      const d = decodeSaucerCalls(c.spec.contractId, data);
      expect(d.reasons).toEqual([]);
      c.check(d.calls);
    });
  }

  it(`${LIQUIDITYOS_TOOLS.HTS_TOKEN_ALLOWANCE}: exact fungible and single-serial NFT allowances`, async () => {
    const tool = toolsFor().get(LIQUIDITYOS_TOOLS.HTS_TOKEN_ALLOWANCE)!;
    const f = await tool.execute(client, dryCtx(), { tokenId: A.usdcId, spenderId: A.npmId, amount: '300539106' });
    expect(f.type).toBe('AccountAllowanceApproveTransaction');
    const ft = Transaction.fromBytes(f.bytes) as AccountAllowanceApproveTransaction;
    expect(ft.tokenApprovals.map((t) => [t.tokenId.toString(), t.spenderAccountId?.toString(), t.ownerAccountId?.toString(), t.amount?.toString()])).toEqual([[A.usdcId, A.npmId, HOT_ID, '300539106']]);
    expect(ft.hbarApprovals).toHaveLength(0);
    const n = await tool.execute(client, dryCtx(), { tokenId: A.v2LpNft, spenderId: A.npmId, serial: 523 });
    const nt = Transaction.fromBytes(n.bytes) as AccountAllowanceApproveTransaction;
    expect(nt.tokenNftApprovals.map((t) => [t.tokenId.toString(), t.spenderAccountId?.toString(), t.serialNumbers?.map(String), Boolean(t.allSerials)])).toEqual([[A.v2LpNft, A.npmId, ['523'], false]]);
  });
});

// ---------------------------------------------------------------------------------------------
// Tool rules: 0.0.15057, minOut, slippage, bounds
// ---------------------------------------------------------------------------------------------

async function expectRejected(tools: Map<string, Tool>, method: string, args: Record<string, unknown>, code: string): Promise<void> {
  const runner = new FakeRunner();
  const ctx: Context = { mode: AgentMode.CUSTOM_EXECUTE_TX, accountId: HOT_ID, transactionStrategy: new ExecutorStrategy(runner) };
  const r = await tools.get(method)!.execute(client, ctx, args);
  expect(r.raw.status).toBe('ERROR');
  expect(r.raw.error).toContain(code);
  expect(classifyToolResult(r).kind).toBe('failure');
  expect(runner.calls).toHaveLength(0); // nothing submitted
}

describe('tool rules (enforced inside every write tool)', () => {
  it('0.0.15057 is rejected: as an allowance spender, and as a (misconfigured) contract', async () => {
    const tools = toolsFor();
    await expectRejected(tools, LIQUIDITYOS_TOOLS.HTS_TOKEN_ALLOWANCE, { tokenId: A.usdcId, spenderId: FORBIDDEN, amount: '1' }, 'FORBIDDEN_CONTRACT');
    await expectRejected(tools, LIQUIDITYOS_TOOLS.HTS_TOKEN_ALLOWANCE, { tokenId: FORBIDDEN, spenderId: A.npmId, amount: '1' }, 'FORBIDDEN_TOKEN');
    await expectRejected(tools, LIQUIDITYOS_TOOLS.HTS_TOKEN_ALLOWANCE, { tokenId: A.whbarTokenId, spenderId: A.routerV2Id, amount: '1' }, 'FORBIDDEN_TOKEN');
    const rogue = toolsFor({ addresses: { npmId: FORBIDDEN, routerV2Id: FORBIDDEN } });
    await expectRejected(rogue, LIQUIDITYOS_TOOLS.V2_BURN, { serial: 1 }, 'FORBIDDEN_CONTRACT');
    await expectRejected(rogue, LIQUIDITYOS_TOOLS.V2_SWAP_EXACT_IN, { direction: 'hbar->usdc', amountIn: '1', minOut: '1', slippageBps: 10 }, 'FORBIDDEN_CONTRACT');
    // and a contract that is merely not allowlisted
    await expectRejected(toolsFor({ addresses: { routerV1Id: '0.0.424242' } }), LIQUIDITYOS_TOOLS.V1_REMOVE_LIQUIDITY, { lpAmount: '1', minUsdc: '1', minHbar: '1', slippageBps: 10 }, 'NOT_ALLOWLISTED');
  });

  it('minOut 0 is rejected on swaps and decreases', async () => {
    const tools = toolsFor();
    for (const m of [LIQUIDITYOS_TOOLS.V2_SWAP_EXACT_IN, LIQUIDITYOS_TOOLS.V1_SWAP_EXACT_IN]) {
      for (const direction of ['hbar->usdc', 'usdc->hbar']) await expectRejected(tools, m, { direction, amountIn: '1000', minOut: '0', slippageBps: 100 }, 'MIN_OUT_ZERO');
    }
    await expectRejected(tools, LIQUIDITYOS_TOOLS.V2_EXIT, { serial: 1, liquidity: '10', amount0Min: '0', amount1Min: '0', slippageBps: 100 }, 'MIN_OUT_ZERO');
    await expectRejected(tools, LIQUIDITYOS_TOOLS.V1_REMOVE_LIQUIDITY, { lpAmount: '10', minUsdc: '0', minHbar: '5', slippageBps: 100 }, 'MIN_OUT_ZERO');
    await expectRejected(tools, LIQUIDITYOS_TOOLS.V1_ADD_LIQUIDITY, { usdcAmount: '10', minUsdc: '9', minHbar: '0', hbarPayTinybar: '100', slippageBps: 100 }, 'MIN_OUT_ZERO');
    // a one-sided decrease is fine (range order), and a collect-only exit has no decrease
    const ok = await tools.get(LIQUIDITYOS_TOOLS.V2_EXIT)!.execute(client, dryCtx(), { serial: 1, liquidity: '10', amount0Min: '0', amount1Min: '5', slippageBps: 100 });
    expect(ok.status).toBe('SUCCESS');
    const collect = await tools.get(LIQUIDITYOS_TOOLS.V2_EXIT)!.execute(client, dryCtx(), { serial: 1, liquidity: '0', amount0Min: '0', amount1Min: '0', slippageBps: 0 });
    expect(collect.status).toBe('SUCCESS');
  });

  it('slippage above policy.maxSlippageBps, bad deadlines and unbounded allowances are rejected', async () => {
    const tools = toolsFor({ policy: policyConfig({ maxSlippageBps: 50 }) });
    await expectRejected(tools, LIQUIDITYOS_TOOLS.V2_SWAP_EXACT_IN, { direction: 'hbar->usdc', amountIn: '1000', minOut: '900', slippageBps: 51 }, 'SLIPPAGE');
    await expectRejected(tools, LIQUIDITYOS_TOOLS.V2_SWAP_EXACT_IN, { direction: 'hbar->usdc', amountIn: '1000', minOut: '990', slippageBps: 50, deadline: NOW_SEC - 1 }, 'INVALID_DEADLINE');
    await expectRejected(tools, LIQUIDITYOS_TOOLS.V2_SWAP_EXACT_IN, { direction: 'hbar->usdc', amountIn: '1000', minOut: '990', slippageBps: 50, deadline: NOW_SEC + 7200 }, 'INVALID_DEADLINE');
    // USDC allowances are bounded by the daily turnover cap (3000 USD → 3e9 base units by default)
    await expectRejected(toolsFor(), LIQUIDITYOS_TOOLS.HTS_TOKEN_ALLOWANCE, { tokenId: A.usdcId, spenderId: A.npmId, amount: (3_000_000_000n + 1n).toString() }, 'ALLOWANCE_CAP');
    await expectRejected(toolsFor(), LIQUIDITYOS_TOOLS.HTS_TOKEN_ALLOWANCE, { tokenId: A.usdcId, spenderId: A.npmId, amount: '0' }, 'ALLOWANCE_ZERO');
    // V1 LP allowances are bounded by the LP balance
    await expectRejected(toolsFor({ tokenBalance: async () => 100n }), LIQUIDITYOS_TOOLS.HTS_TOKEN_ALLOWANCE, { tokenId: A.v1LpToken, spenderId: A.routerV1Id, amount: '101' }, 'ALLOWANCE_CAP');
    // per-token spenders: the LP NFT only to the position manager, USDC never to a random allowlisted contract
    await expectRejected(toolsFor(), LIQUIDITYOS_TOOLS.HTS_TOKEN_ALLOWANCE, { tokenId: A.v2LpNft, spenderId: A.routerV2Id, serial: 1 }, 'SPENDER_NOT_ALLOWED');
    await expectRejected(toolsFor(), LIQUIDITYOS_TOOLS.HTS_TOKEN_ALLOWANCE, { tokenId: A.usdcId, spenderId: A.quoterId, amount: '1' }, 'SPENDER_NOT_ALLOWED');
  });

  it('AUTONOMOUS mode is refused before anything is built for the network (intent must be persisted first)', async () => {
    const r = await toolsFor().get(LIQUIDITYOS_TOOLS.V2_BURN)!.execute(client, { mode: AgentMode.AUTONOMOUS, accountId: HOT_ID }, { serial: 1 });
    expect(r.raw.status).toBe('ERROR');
    expect(r.raw.error).toContain('CUSTOM_EXECUTE_TX');
  });
});

// ---------------------------------------------------------------------------------------------
// Policy hook: blocks return ERROR and submit nothing
// ---------------------------------------------------------------------------------------------

/** A tool that skips the plugin's own rules and builds an arbitrary transaction (what the policy must catch). */
class RogueTool extends BaseTransactionTool {
  override method: string;
  override name = 'rogue';
  override description = 'test-only tool that builds an arbitrary transaction';
  override parameters = z.object({});
  constructor(
    method: string,
    private readonly build: () => Transaction,
    private readonly slippageBps = 0,
  ) {
    super();
    this.method = method;
  }
  override async normalizeParams() {
    return { kind: 'rogue', venue: 'rogue', checks: { contractIds: [], minOutsPositive: true, slippageBps: this.slippageBps }, intent: {} };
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

const contractTx = (contractId: string, data: string) => new ContractExecuteTransaction().setContractId(ContractId.fromString(contractId)).setGas(1_000_000).setFunctionParameters(Uint8Array.from(Buffer.from(data.slice(2), 'hex')));

describe('LiquidityOsPolicy (pre-submission re-check against src/policy)', () => {
  const policyFor = (over: Partial<ConstructorParameters<typeof LiquidityOsPolicy>[0]> = {}) => new LiquidityOsPolicy({ policy: DEFAULT_POLICY, hotEvm: HOT_EVM, hotId: HOT_ID, relevantTools: ['*'], ...over });
  const run = async (tool: Tool, policy: LiquidityOsPolicy, args: Record<string, unknown> = {}) => {
    const runner = new FakeRunner();
    const ctx: Context = { mode: AgentMode.CUSTOM_EXECUTE_TX, accountId: HOT_ID, transactionStrategy: new ExecutorStrategy(runner), hooks: [policy] };
    const r = await tool.execute(client, ctx, args);
    return { r, runner };
  };

  it('a block returns raw.status ERROR (does not throw) and submits nothing; reasons are structured', async () => {
    const policy = policyFor();
    const tool = new RogueTool('rogue_forbidden', () => contractTx(FORBIDDEN, '0x12345678'));
    const args = {};
    const { r, runner } = await run(tool, policy, args);
    expect(r.raw.status).toBe('ERROR');
    expect(r.raw.error).toContain('blocked by policy: LiquidityOsPolicy');
    expect(runner.calls).toHaveLength(0);
    expect(policy.blockFor(args)?.reasons.join(' ')).toContain('FORBIDDEN_CONTRACT');
    expect(policy.blocks.at(-1)?.stage).toBe('postCore');
  });

  it('decodes calldata: minOut 0, foreign recipients, unknown selectors, other transaction types', async () => {
    const policy = policyFor();
    const zeroMin = v2SwapExactInCall({ direction: 'hbar->usdc', amountIn: 1000n, minOut: 0n, recipient: HOT_EVM, deadline: D });
    const thief = v2SwapExactInCall({ direction: 'hbar->usdc', amountIn: 1000n, minOut: 10n, recipient: '0x000000000000000000000000000000000000dEaD', deadline: D });
    const cases: Array<[Transaction, string]> = [
      [contractTx(zeroMin.contractId, zeroMin.data), 'MIN_OUT_ZERO'],
      [contractTx(thief.contractId, thief.data), 'RECIPIENT'],
      [contractTx(A.npmId, npmIface.encodeFunctionData('increaseLiquidity', [{ tokenSN: 1, amount0Desired: 1, amount1Desired: 1, amount0Min: 0, amount1Min: 0, deadline: D }])), 'UNKNOWN_CALL'],
      [contractTx(A.quoterId, '0x12345678'), 'UNDECODED_CALL'],
      [new TransferTransaction(), 'UNSUPPORTED_TRANSACTION'],
      [new AccountAllowanceApproveTransaction().approveTokenAllowance(A.whbarTokenId, HOT_ID, ContractId.fromString(A.routerV2Id), 1), 'FORBIDDEN_TOKEN'],
      [new AccountAllowanceApproveTransaction().approveTokenAllowance(A.usdcId, HOT_ID, ContractId.fromString(FORBIDDEN), 1), 'FORBIDDEN_CONTRACT'],
      [new AccountAllowanceApproveTransaction().approveHbarAllowance(HOT_ID, ContractId.fromString(A.npmId), new Hbar(1)), 'HBAR_ALLOWANCE'],
    ];
    for (const [tx, code] of cases) {
      const { r, runner } = await run(new RogueTool('rogue', () => tx), policy);
      expect(r.raw.status, code).toBe('ERROR');
      expect(runner.calls, code).toHaveLength(0);
      expect(policy.blocks.at(-1)?.reasons.join(' '), code).toContain(code);
    }
    // slippage declared by the tool is re-checked too
    const fine = v2SwapExactInCall({ direction: 'hbar->usdc', amountIn: 1000n, minOut: 10n, recipient: HOT_EVM, deadline: D });
    const { runner } = await run(new RogueTool('rogue', () => contractTx(fine.contractId, fine.data), 101), policy);
    expect(runner.calls).toHaveLength(0);
    expect(policy.blocks.at(-1)?.reasons.join(' ')).toContain('SLIPPAGE');
    // … and the same transaction with an acceptable slippage passes and is submitted
    const ok = await run(new RogueTool('rogue', () => contractTx(fine.contractId, fine.data), 100), policy);
    expect(ok.r.raw.status).toBe('SUCCESS');
    expect(ok.runner.calls).toHaveLength(1);
  });

  it('every plugin tool output passes the policy (no false positives on legitimate calls)', async () => {
    for (const c of dryCases) {
      const policy = new LiquidityOsPolicy({ policy: DEFAULT_POLICY, hotEvm: HOT_EVM, hotId: HOT_ID });
      const { r, runner } = await run(toolsFor().get(c.method)!, policy, c.args);
      expect(r.raw.status, c.method).toBe('SUCCESS');
      expect(runner.calls).toHaveLength(1);
      expect(policy.blocks).toEqual([]);
    }
    const tx = Transaction.fromBytes((await toolsFor().get(LIQUIDITYOS_TOOLS.HTS_TOKEN_ALLOWANCE)!.execute(client, dryCtx(), { tokenId: A.v2LpNft, spenderId: A.npmId, serial: 9 })).bytes);
    expect(inspectTransaction(tx, undefined, { policy: DEFAULT_POLICY, hotEvm: HOT_EVM, hotId: HOT_ID })).toEqual([]);
  });

  it('the emergency pause blocks at the first stage', async () => {
    const policy = new LiquidityOsPolicy({ policy: DEFAULT_POLICY, hotEvm: HOT_EVM, isPaused: () => true });
    const hook = new StageHook();
    const runner = new FakeRunner();
    const ctx: Context = { mode: AgentMode.CUSTOM_EXECUTE_TX, accountId: HOT_ID, transactionStrategy: new ExecutorStrategy(runner), hooks: [policy, hook] };
    const r = await toolsFor().get(LIQUIDITYOS_TOOLS.V2_BURN)!.execute(client, ctx, { serial: 1 });
    expect(r.raw.status).toBe('ERROR');
    expect(runner.calls).toHaveLength(0);
    expect(hook.stages).toEqual([]); // blocked before normalisation
    expect(policy.blocks[0]?.reasons).toEqual(['PAUSED: emergency pause is active']);
    // read-only tools are not blocked, even with relevantTools ['*']
    const all = new LiquidityOsPolicy({ policy: DEFAULT_POLICY, hotEvm: HOT_EVM, isPaused: () => true, relevantTools: ['*'] });
    const reader = { poolState: async () => ({ poolId: A.poolV2Id, poolEvm: A.poolV2Evm, token0: '', token1: '', fee: 3000, tickSpacing: 60, tick: 1, sqrtPriceX96: '1', liquidity: '1', priceUsdcPerHbar: 1 }), positions: async () => [] };
    const q = await toolsFor({ reader }).get(LIQUIDITYOS_TOOLS.V2_POOL_STATE)!.execute(client, { ...ctx, hooks: [all] }, {});
    expect(q.raw.status).toBe('SUCCESS');
    expect(all.blocks).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------
// ExecutorStrategy + recorder hook (persisted intent, never throw after submission)
// ---------------------------------------------------------------------------------------------

describe('ExecutorStrategy and ActionRecorderHook', () => {
  const route = (exec: OfflineExecutor, over: Partial<ConstructorParameters<typeof AgentKitRoute>[0]> = {}) => new AgentKitRoute({ exec, hotId: HOT_ID, hotEvm: HOT_EVM, policy: DEFAULT_POLICY, ...over });

  it('submits through Executor.run: intent row, pre-generated tx id and signed bytes before the send; TxOutcome comes back', async () => {
    const db = memDb();
    const exec = new OfflineExecutor(db);
    const rt = route(exec);
    const r = (await rt.call(LIQUIDITYOS_TOOLS.V2_BURN, { serial: 523, decisionId: 'live-1:5' })) as { raw: Record<string, any> };
    expect(r.raw.status).toBe('SUCCESS');
    expect(classifyToolResult(r as { raw: unknown; humanMessage: string }).kind).toBe('success');
    const [row] = actionRows(db);
    expect(row).toMatchObject({ kind: 'v2_burn', venue: 'saucerswap-v2', decision_id: 'live-1:5', status: 'confirmed' });
    expect(row!.tx_id).toBe(r.raw.transactionId);
    expect(row!.signed_bytes_hex).toMatch(/^0x[0-9a-f]+$/);
    expect(JSON.parse(row!.params_json)).toEqual({ serial: 523, via: 'agentkit', tool: LIQUIDITYOS_TOOLS.V2_BURN });
    // the frozen bytes that were sent are the stored signed bytes
    expect(hexlify(exec.sent[0]!.toBytes())).toBe(row!.signed_bytes_hex);
    // TxOutcome shape preserved (hashscan, gasUsed, fee) and annotated by the recorder hook
    const outcome = r.raw.outcome as TxOutcome;
    expect(outcome).toMatchObject({ actionId: row!.id, txId: row!.tx_id, status: 'SUCCESS', gasUsed: 456_789, feeTinybar: 12_345 });
    expect(outcome.hashscan).toContain('/transaction/');
    const result = JSON.parse(row!.result_json!);
    expect(result).toMatchObject({ txId: row!.tx_id, gasUsed: 456_789, feeTinybar: 12_345, agentKit: { plugin: PLUGIN_NAME, tool: LIQUIDITYOS_TOOLS.V2_BURN, toolStatus: 'SUCCESS', toolTransactionId: row!.tx_id } });
    expect(rt.recorder.records).toEqual([expect.objectContaining({ how: 'annotated', actionId: row!.id, txId: row!.tx_id })]);
    // results are JSON-safe (no bigint): the kit's api.run stringifies them
    const api = new HederaAgentAPI(client, rt.context, [...rt.tools.values()]);
    const s = await api.run(LIQUIDITYOS_TOOLS.V2_BURN, { serial: 524 });
    expect(JSON.parse(s).raw.status).toBe('SUCCESS');
  });

  it('a failed transaction is an ERROR result that still carries the TxOutcome (classified as failure)', async () => {
    const db = memDb();
    const exec = new OfflineExecutor(db);
    exec.waitMirror = async () => ({ result: 'CONTRACT_REVERT_EXECUTED', fee: 1, gasUsed: 2, errorMessage: 'revert' });
    const r = (await route(exec).call(LIQUIDITYOS_TOOLS.V2_BURN, { serial: 1 })) as { raw: Record<string, any>; humanMessage: string };
    expect(r.raw).toMatchObject({ status: 'ERROR', errorCode: 'CONTRACT_REVERT_EXECUTED', outcome: { status: 'CONTRACT_REVERT_EXECUTED' } });
    expect(classifyToolResult(r)).toMatchObject({ kind: 'failure', errorCode: 'CONTRACT_REVERT_EXECUTED', transactionId: r.raw.transactionId });
    expect(actionRows(db)[0]!.status).toBe('failed');
  });

  it('unknown outcome after submission: no throw, the tx id survives (upstream #1139), the row stays open for reconciliation', async () => {
    const db = memDb();
    const exec = new OfflineExecutor(db);
    exec.sendError = new Error('socket hang up');
    exec.mirrorKnows = false;
    const rt = route(exec);
    const r = (await rt.call(LIQUIDITYOS_TOOLS.V2_BURN, { serial: 1 })) as { raw: Record<string, any> };
    const [row] = actionRows(db);
    expect(r.raw).toMatchObject({ status: 'ERROR', errorCode: 'OUTCOME_UNKNOWN', transactionId: row!.tx_id, actionId: row!.id });
    expect(row!.status).toBe('unknown');
    expect(JSON.parse(row!.result_json!).agentKit).toMatchObject({ toolStatus: 'ERROR', errorCode: 'OUTCOME_UNKNOWN' });
    // the route surfaces it as an error carrying the tx id (executeMirror records it; never resubmitted)
    exec.sendError = new Error('socket hang up');
    const err = await rt.submit({ kind: 'v2_burn', venue: 'saucerswap-v2', intent: {}, op: { op: 'v2_burn', serial: 2 }, build: () => new TransferTransaction() }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AgentKitToolError);
    expect((err as AgentKitToolError).transactionId).toMatch(/^0\.0\.7777@/);
  });

  it('a throw before submission is a plain ERROR with no tx id; transactions without LiquidityOS metadata are refused', async () => {
    const runner = new FakeRunner('throw-before');
    const recorder = new ActionRecorderHook(memDb());
    const ctx: Context = { mode: AgentMode.CUSTOM_EXECUTE_TX, accountId: HOT_ID, transactionStrategy: new ExecutorStrategy(runner), hooks: [recorder] };
    const r = await toolsFor().get(LIQUIDITYOS_TOOLS.V2_BURN)!.execute(client, ctx, { serial: 1 });
    expect(r.raw.status).toBe('ERROR');
    expect(r.raw.transactionId).toBeUndefined();
    expect(recorder.records).toEqual([]);
    await expect(new ExecutorStrategy(new FakeRunner()).handle(new TransferTransaction(), client, ctx)).rejects.toThrow(/no LiquidityOS action metadata/);
  });

  it('the recorder never throws, even when its DB write fails (the tool result keeps the tx id)', async () => {
    const db = memDb();
    db.close();
    const recorder = new ActionRecorderHook(db);
    const runner = new FakeRunner();
    const ctx: Context = { mode: AgentMode.CUSTOM_EXECUTE_TX, accountId: HOT_ID, transactionStrategy: new ExecutorStrategy(runner), hooks: [recorder] };
    const r = await toolsFor().get(LIQUIDITYOS_TOOLS.V2_BURN)!.execute(client, ctx, { serial: 1 });
    expect(r.raw.status).toBe('SUCCESS');
    expect(r.raw.transactionId).toBe(`${HOT_ID}@${NOW_SEC}.000000001`);
    expect(recorder.errors.length).toBe(1);
  });

  it('inserts a row when another strategy submitted (no Executor row exists)', async () => {
    const db = memDb();
    const recorder = new ActionRecorderHook(db);
    const runner = new FakeRunner(); // returns an actionId that is not in this DB
    const ctx: Context = { mode: AgentMode.CUSTOM_EXECUTE_TX, accountId: HOT_ID, transactionStrategy: new ExecutorStrategy(runner), hooks: [recorder] };
    await toolsFor().get(LIQUIDITYOS_TOOLS.V2_EXIT)!.execute(client, ctx, { serial: 9, liquidity: '0', amount0Min: '0', amount1Min: '0', slippageBps: 0, decisionId: 'd-1' });
    expect(actionRows(db)).toEqual([expect.objectContaining({ kind: 'v2_exit', venue: 'saucerswap-v2', decision_id: 'd-1', status: 'confirmed', tx_id: `${HOT_ID}@${NOW_SEC}.000000001` })]);
    expect(recorder.records[0]?.how).toBe('inserted');
  });
});

// ---------------------------------------------------------------------------------------------
// Rail parity: the Agent Kit route sends exactly what the direct path sends
// ---------------------------------------------------------------------------------------------

describe('SaucerSwapRail via the Agent Kit route ≡ direct path', () => {
  type Scenario = (rail: SaucerSwapRail) => Promise<unknown>;
  const Q = { tickLower: 38_760, tickUpper: 39_840, liquidity: '123456', amount0Desired: 100_000_000n, amount1Desired: 5_000_000_000n, amount0Min: 99_000_000n, amount1Min: 4_950_000_000n };
  const scenarios: Record<string, Scenario> = {
    'v2Mint (USDC allowance + mint)': (r) => r.v2Mint(Q, 'live-1:5', { slippageBps: 100 }),
    'v2Exit (simulated mins)': (r) => r.v2Exit(523, 777n, 'live-1:5', 100),
    'v2Exit collect-only': (r) => r.v2Exit(523, 0n, 'live-1:5', 100),
    'v2Burn (NFT allowance + burn)': (r) => r.v2Burn(523, 'live-1:5'),
    'v2SwapHbarForUsdc': (r) => r.v2SwapHbarForUsdc(1_000_000_000n, 19_305_000n, 'live-1:5', 100),
    'v2SwapUsdcForHbar (allowance + swap)': (r) => r.v2SwapUsdcForHbar(20_000_000n, 990_000_000n, 'live-1:5', 100),
    'v1SwapHbarForUsdc': (r) => r.v1SwapHbarForUsdc(1_000_000_000n, 19_000_000n, 'live-1:5', 50),
    'v1SwapUsdcForHbar (allowance + swap)': (r) => r.v1SwapUsdcForHbar(20_000_000n, 990_000_000n, 'live-1:5', 50),
    'v1Add (allowance + add)': (r) => r.v1Add(20_000_000n, 100, 'live-1:5'),
    'v1Remove (LP allowance + remove)': (r) => r.v1Remove(1_000_000n, 100, 'live-1:5'),
  };

  const runBoth = async (scenario: Scenario) => {
    const out = {} as Record<'direct' | 'agentkit', { exec: OfflineExecutor; db: DB; result: unknown; route?: AgentKitRoute }>;
    for (const via of ['direct', 'agentkit'] as const) {
      const db = memDb();
      const exec = new OfflineExecutor(db);
      const base = new SaucerSwapRail(exec, HOT_ID, HOT_EVM, fakeReads());
      const route = via === 'agentkit' ? new AgentKitRoute({ exec, hotId: HOT_ID, hotEvm: HOT_EVM, policy: DEFAULT_POLICY }) : undefined;
      const rail = base.via(route);
      expect(rail.routeName).toBe(via);
      const result = await scenario(rail);
      out[via] = { exec, db, result, ...(route ? { route } : {}) };
    }
    return out;
  };

  for (const [name, scenario] of Object.entries(scenarios)) {
    it(name, async () => {
      const { direct, agentkit } = await runBoth(scenario);
      expect(direct.exec.sent.length).toBeGreaterThan(0);
      // identical transactions: contract, gas, payable, calldata bytes, max fee, memo kind; same allowance bodies
      expect(agentkit.exec.sent.map(txFacts)).toEqual(direct.exec.sent.map(txFacts));
      // identical action rows (kind / venue / decision / status); the plugin intent is a superset of the direct one
      const dRows = actionRows(direct.db);
      const aRows = actionRows(agentkit.db);
      expect(aRows.map((r) => [r.kind, r.venue, r.decision_id, r.status])).toEqual(dRows.map((r) => [r.kind, r.venue, r.decision_id, r.status]));
      dRows.forEach((d, i) => {
        expect(JSON.parse(aRows[i]!.params_json)).toMatchObject({ ...JSON.parse(d.params_json), via: 'agentkit' });
        expect(JSON.parse(aRows[i]!.result_json!).agentKit?.plugin).toBe(PLUGIN_NAME);
        expect(JSON.parse(d.result_json!).agentKit).toBeUndefined();
      });
      expect(agentkit.route!.policy.blocks).toEqual([]);
      // same return values (TxOutcome shape) apart from ids
      const strip = (x: unknown) => JSON.parse(JSON.stringify(x, (k, v) => (['actionId', 'txId', 'mirrorTxId', 'hashscan'].includes(k) ? undefined : typeof v === 'bigint' ? v.toString() : v)));
      expect(strip(agentkit.result)).toEqual(strip(direct.result));
    });
  }

  it('v2Mint decodes the minted serial on both paths', async () => {
    const { agentkit } = await runBoth(scenarios['v2Mint (USDC allowance + mint)']!);
    expect(agentkit.result).toMatchObject({ serial: 523, liquidity: 777n, amount0: 5n, amount1: 6n });
  });
});

// ---------------------------------------------------------------------------------------------
// executeMirror routed through the plugin
// ---------------------------------------------------------------------------------------------

describe('executeMirror via agentkit', () => {
  const plan = (): RailPlan => ({
    shape: { kind: 'RESERVE', deployFraction: 0, hbarValueShare: 0 },
    steps: [{ kind: 'swap', direction: 'hbar->usdc', amountIn: 10, expectedOut: 19 }],
    notionalUsd: 0.5,
    notionalRailUsdc: 20,
    needsHbar: 10.26,
    hbarInflow: 0,
    estFeesHbar: 0.26,
    contractIds: [A.routerV2Id, A.quoterId],
    tokenIds: [A.usdcId, A.whbarTokenId],
    minOutsPositive: true,
    slippageBps: 100,
    gasReserveHbar: 20,
    target: { workingUsd: 0, deployUsd: 0, hbarShare: 0 },
    summary: 'test: swap 10 HBAR → USDC',
  });

  let dir = '';
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'lqos-agentkit-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const exec = async (via: 'direct' | 'agentkit', paused = false, configure: (ex: OfflineExecutor) => void = () => {}) => {
    const db = memDb();
    const ex = new OfflineExecutor(db);
    configure(ex);
    const rail = new SaucerSwapRail(ex, HOT_ID, HOT_EVM, fakeReads());
    const file = join(dir, `${via}-${paused}.jsonl`);
    const agentKit = via === 'agentkit' ? new AgentKitRoute({ exec: ex, hotId: HOT_ID, hotEvm: HOT_EVM, policy: DEFAULT_POLICY, isPaused: () => paused }) : undefined;
    const res = await executeMirror(rail, plan(), 'live-1:5', { via, ...(agentKit ? { agentKit } : {}), evidenceFile: file });
    let evidence: Array<Record<string, unknown>> = [];
    try {
      evidence = readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
    } catch {
      /* no rows */
    }
    return { res, db, ex, evidence };
  };

  it('same transaction, same evidence row (+ via), same StepOutcome / TxOutcome fields as the direct path', async () => {
    const d = await exec('direct');
    const a = await exec('agentkit');
    expect(a.res.status).toBe('executed');
    expect(a.res.via).toBe('agentkit');
    expect(d.res.via).toBe('direct');
    expect(a.ex.sent.map(txFacts)).toEqual(d.ex.sent.map(txFacts));
    expect(txFacts(a.ex.sent[0]!)).toMatchObject({ contractId: A.routerV2Id, payable: '1000000000', gas: '1000000' });
    const strip = (o: Record<string, unknown>) => {
      const { at: _at, txId: _t, hashscan: _h, via: _v, ...rest } = o;
      return rest;
    };
    expect(a.evidence.map(strip)).toEqual(d.evidence.map(strip));
    expect(a.evidence[0]).toMatchObject({ step: 'mirror_v2_swap_hbar_usdc', status: 'SUCCESS', via: 'agentkit', gasUsed: 456_789, feeHbar: 0.00012345, decisionId: 'live-1:5' });
    expect(d.evidence[0]!.via).toBeUndefined();
    expect(a.res.outcomes.map(({ txId: _t, hashscan: _h, ...o }) => o)).toEqual(d.res.outcomes.map(({ txId: _t, hashscan: _h, ...o }) => o));
    expect(a.res.txIds).toEqual([actionRows(a.db)[0]!.tx_id]);
    expect(a.res.after).not.toBeNull();
  });

  it('via agentkit without an explicit route builds one over the rail executor', async () => {
    const db = memDb();
    const ex = new OfflineExecutor(db);
    const res = await executeMirror(new SaucerSwapRail(ex, HOT_ID, HOT_EVM, fakeReads()), plan(), 'live-1:6', { via: 'agentkit', policy: DEFAULT_POLICY, evidenceFile: join(dir, 'default.jsonl') });
    expect(res).toMatchObject({ status: 'executed', via: 'agentkit' });
    expect(JSON.parse(actionRows(db)[0]!.result_json!).agentKit.tool).toBe(LIQUIDITYOS_TOOLS.V2_SWAP_EXACT_IN);
  });

  it('a paused policy stops the step before anything is persisted or sent', async () => {
    const a = await exec('agentkit', true);
    expect(a.res.status).toBe('failed');
    expect(a.res.outcomes[0]).toMatchObject({ status: 'ERROR' });
    expect(a.res.outcomes[0]!.error).toContain('PAUSED');
    expect(a.ex.sent).toHaveLength(0);
    expect(actionRows(a.db)).toHaveLength(0);
    expect(a.evidence).toHaveLength(0);
  });

  it('an unknown outcome keeps the persisted tx id on the step and leaves the row open (never resubmitted)', async () => {
    const a = await exec('agentkit', false, (ex) => {
      ex.sendError = new Error('socket hang up');
      ex.mirrorKnows = false;
    });
    const [row] = actionRows(a.db);
    expect(a.res.status).toBe('failed');
    expect(a.ex.sent).toHaveLength(1);
    expect(row).toMatchObject({ kind: 'v2_swap_hbar_usdc', status: 'unknown' });
    expect(a.res.outcomes[0]).toMatchObject({ status: 'ERROR', txId: row!.tx_id });
    expect(a.res.outcomes[0]!.error).toContain(row!.tx_id!);
    expect(a.res.txIds).toEqual([]); // like the direct path: only known outcomes are listed
  });
});

// ---------------------------------------------------------------------------------------------
// Query tools over the kit's mirror-node service
// ---------------------------------------------------------------------------------------------

describe('query tools', () => {
  it('saucerswap_v2_pool_state and saucerswap_v2_positions read through context.mirrornodeService', async () => {
    const sqrt = BigInt(v3.TickMath.getSqrtRatioAtTick(POOL_TICK).toString());
    const svc = {
      async callContract(to: string, data: string) {
        if (lc(to) === lc(A.poolV2Evm)) {
          const fn = poolV2Iface.parseTransaction({ data })!.name;
          const values: Record<string, unknown[]> = {
            slot0: [sqrt, POOL_TICK, 0, 1, 1, 0x44, true],
            liquidity: [123n],
            fee: [3000],
            tickSpacing: [60],
            token0: [getAddress(A.usdcEvm)],
            token1: [getAddress(A.whbarEvm)],
          };
          return poolV2Iface.encodeFunctionResult(fn, values[fn]!);
        }
        if (lc(to) === lc(longZero(A.npmId))) {
          const serial = Number(npmIface.decodeFunctionData('positions', data)[0]);
          return npmIface.encodeFunctionResult('positions', [getAddress(A.usdcEvm), getAddress(A.whbarEvm), 3000, 38_760, 39_840, BigInt(serial) * 10n, 0n, 0n, 7n, 8n]);
        }
        throw new Error(`unexpected call to ${to}`);
      },
      async getAccountNfts() {
        return {
          nfts: [
            { token_id: A.v2LpNft, serial_number: 523, deleted: false },
            { token_id: '0.0.999', serial_number: 1, deleted: false },
          ],
          links: { next: null },
        };
      },
    } as unknown as IHederaMirrornodeService;
    const tools = toolsFor();
    const ctx: Context = { mode: AgentMode.RETURN_BYTES, accountId: HOT_ID, mirrornodeService: svc };
    const pool = await tools.get(LIQUIDITYOS_TOOLS.V2_POOL_STATE)!.execute(client, ctx, {});
    expect(pool.raw).toMatchObject({ poolId: A.poolV2Id, tick: POOL_TICK, fee: 3000, tickSpacing: 60, liquidity: '123', sqrtPriceX96: sqrt.toString() });
    expect(pool.raw.priceUsdcPerHbar).toBeCloseTo(sForTestnetTick(POOL_TICK), 6);
    const pos = await tools.get(LIQUIDITYOS_TOOLS.V2_POSITIONS)!.execute(client, ctx, {});
    expect(pos.raw).toEqual({ status: 'SUCCESS', accountId: HOT_ID, positions: [{ serial: 523, token0: getAddress(A.usdcEvm), token1: getAddress(A.whbarEvm), fee: 3000, tickLower: 38_760, tickUpper: 39_840, liquidity: '5230', tokensOwed0: '7', tokensOwed1: '8' }] });
    expect(() => JSON.stringify(pos)).not.toThrow();
  });
});
