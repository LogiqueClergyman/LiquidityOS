/**
 * Executor integration: a `RailRoute` (src/venues/saucerswap.ts) that performs every SaucerSwapRail write by calling the
 * `liquidityos-saucerswap` Agent Kit tools directly from code (the LLM never calls tools), with
 *
 *   context = { mode: AgentMode.CUSTOM_EXECUTE_TX, accountId: hot,
 *               transactionStrategy: ExecutorStrategy(executor),
 *               hooks: [LiquidityOsPolicy, ActionRecorderHook, ...extraHooks] }
 *
 * so hooks and policies fire on every call, and submission still goes through `Executor.run` (persisted intent,
 * pre-generated tx id, signed bytes, mirror reconciliation). The tool result is always checked — a policy block
 * RETURNS `raw.status: 'ERROR'` — and the Executor's TxOutcome comes back unchanged in `raw.outcome`.
 */
import { AgentMode, type AbstractHook, type Context, type Tool } from '@hashgraph/hedera-agent-kit';
import type { Client } from '@hiero-ledger/sdk';
import type { TxOutcome } from '../../exec/tx.ts';
import type { PolicyConfig } from '../../policy/config.ts';
import type { DB } from '../../store/db.ts';
import type { RailOp, RailOperation, RailRoute } from '../../venues/saucerswap.ts';
import { TESTNET_SAUCER, type SaucerAddresses } from '../../venues/saucerswap-calls.ts';
import { ActionRecorderHook, LiquidityOsPolicy, type PolicyBlock } from './hooks.ts';
import { createLiquidityOsTools, ExecutorStrategy, LIQUIDITYOS_TOOLS, type LiquidityOsRawResult, type TxRunner } from './plugin.ts';

export interface AgentKitRouteOptions {
  /** The executor (Executor satisfies this): submission, client, DB for the recorder, mirror for LP balances. */
  exec: TxRunner & { client: Client; db?: DB; mirror?: { get<T>(path: string): Promise<T> } };
  hotId: string;
  hotEvm: string;
  policy: PolicyConfig;
  /** Emergency pause flag (default: never paused). */
  isPaused?: () => boolean;
  addresses?: Partial<SaucerAddresses>;
  /** Extra hooks after the LiquidityOS policy and recorder (e.g. HcsAuditTrailHook on a separate topic). */
  extraHooks?: AbstractHook[];
  now?: () => number;
  /** DB for the recorder hook (default: exec.db). */
  db?: DB;
}

/** A tool call that did not produce a TxOutcome (policy block, rule violation, unknown outcome). */
export class AgentKitToolError extends Error {
  constructor(
    readonly method: string,
    readonly raw: Partial<LiquidityOsRawResult> | undefined,
    readonly block?: PolicyBlock,
  ) {
    const why = block ? `blocked by LiquidityOsPolicy (${block.stage}): ${block.reasons.join('; ')}` : (raw?.error ?? `no result (${String(raw?.status ?? 'unknown')})`);
    super(`${method}: ${why}${raw?.transactionId ? ` [tx ${raw.transactionId}${raw.actionId ? `, action ${raw.actionId}` : ''}]` : ''}`);
    this.name = 'AgentKitToolError';
  }
  /** Set when the transaction was submitted but its outcome is unknown (reconcile; never resubmit). */
  get transactionId(): string | undefined {
    return this.raw?.transactionId || undefined;
  }
}

const str = (x: bigint): string => x.toString();
const sec = (x: bigint): number => Number(x);

/** Typed rail operation → Agent Kit tool method + JSON-safe arguments. */
export function toolCallFor(op: RailOp, decisionId?: string): { method: string; args: Record<string, unknown> } {
  const d = decisionId ? { decisionId } : {};
  switch (op.op) {
    case 'approve':
      return { method: LIQUIDITYOS_TOOLS.HTS_TOKEN_ALLOWANCE, args: { tokenId: op.tokenId, spenderId: op.spenderId, amount: str(op.amount), ...d } };
    case 'approve_nft':
      return { method: LIQUIDITYOS_TOOLS.HTS_TOKEN_ALLOWANCE, args: { tokenId: op.tokenId, spenderId: op.spenderId, serial: op.serial, ...d } };
    case 'v2_mint': {
      const a = op.args;
      return {
        method: LIQUIDITYOS_TOOLS.V2_MINT,
        args: {
          ...(op.pool !== undefined ? { pool: op.pool } : {}),
          tickLower: a.tickLower,
          tickUpper: a.tickUpper,
          amount0Desired: str(a.amount0Desired),
          amount1Desired: str(a.amount1Desired),
          amount0Min: str(a.amount0Min),
          amount1Min: str(a.amount1Min),
          feePayTinybar: str(a.feePayTinybar),
          ...(op.liquidity !== undefined ? { liquidity: op.liquidity } : {}),
          slippageBps: op.slippageBps,
          deadline: sec(a.deadline),
          ...d,
        },
      };
    }
    case 'v2_exit': {
      const a = op.args;
      return {
        method: LIQUIDITYOS_TOOLS.V2_EXIT,
        args: {
          ...(op.pool !== undefined ? { pool: op.pool } : {}),
          serial: a.serial,
          liquidity: str(a.liquidity),
          amount0Min: str(a.amount0Min),
          amount1Min: str(a.amount1Min),
          slippageBps: op.slippageBps,
          deadline: sec(a.deadline),
          ...d,
        },
      };
    }
    case 'v2_burn':
      return { method: LIQUIDITYOS_TOOLS.V2_BURN, args: { serial: op.serial, ...d } };
    case 'v2_swap':
    case 'v1_swap': {
      const a = op.args;
      return {
        method: op.op === 'v2_swap' ? LIQUIDITYOS_TOOLS.V2_SWAP_EXACT_IN : LIQUIDITYOS_TOOLS.V1_SWAP_EXACT_IN,
        args: { direction: a.direction, amountIn: str(a.amountIn), minOut: str(a.minOut), slippageBps: op.slippageBps, deadline: sec(a.deadline), ...d },
      };
    }
    case 'v1_add': {
      const a = op.args;
      return {
        method: LIQUIDITYOS_TOOLS.V1_ADD_LIQUIDITY,
        args: { usdcAmount: str(a.usdc), minUsdc: str(a.minUsdc), minHbar: str(a.minHbar), hbarPayTinybar: str(a.hbarPayTinybar), slippageBps: op.slippageBps, deadline: sec(a.deadline), ...d },
      };
    }
    case 'v1_remove': {
      const a = op.args;
      return { method: LIQUIDITYOS_TOOLS.V1_REMOVE_LIQUIDITY, args: { lpAmount: str(a.lpAmount), minUsdc: str(a.minUsdc), minHbar: str(a.minHbar), slippageBps: op.slippageBps, deadline: sec(a.deadline), ...d } };
    }
    case 'v1_add_token': {
      const a = op.args;
      return {
        method: LIQUIDITYOS_TOOLS.V1_ADD_LIQUIDITY,
        args: { pair: op.pair, tokenAmount: str(a.amountToken), minToken: str(a.minToken), minHbar: str(a.minHbar), hbarPayTinybar: str(a.hbarPayTinybar), slippageBps: op.slippageBps, deadline: sec(a.deadline), ...d },
      };
    }
    case 'v1_remove_token': {
      const a = op.args;
      return { method: LIQUIDITYOS_TOOLS.V1_REMOVE_LIQUIDITY, args: { pair: op.pair, lpAmount: str(a.lpAmount), minToken: str(a.minToken), minHbar: str(a.minHbar), slippageBps: op.slippageBps, deadline: sec(a.deadline), ...d } };
    }
    case 'farm_deposit':
      return { method: LIQUIDITYOS_TOOLS.FARM_DEPOSIT, args: { pair: op.pair, amount: str(op.args.amount), feePayTinybar: str(op.args.feeTinybar), ...d } };
    case 'farm_withdraw':
      return { method: LIQUIDITYOS_TOOLS.FARM_WITHDRAW, args: { pair: op.pair, amount: str(op.args.amount), ...d } };
    case 'token_associate':
      return { method: LIQUIDITYOS_TOOLS.HTS_ASSOCIATE_TOKEN, args: { tokenIds: [...op.tokenIds], accountId: op.accountId, ...d } };
    case 'stake_account':
      return { method: LIQUIDITYOS_TOOLS.HEDERA_STAKE_ACCOUNT, args: { nodeId: op.nodeId, declineReward: op.declineReward, accountId: op.accountId, ...d } };
  }
}

function recipientOf(op: RailOp): string | undefined {
  return 'args' in op && 'recipient' in op.args ? op.args.recipient : undefined;
}

export class AgentKitRoute implements RailRoute {
  readonly name = 'agentkit';
  readonly client: Client;
  readonly context: Context;
  readonly tools: ReadonlyMap<string, Tool>;
  readonly policy: LiquidityOsPolicy;
  readonly recorder: ActionRecorderHook;
  private readonly hotEvm: string;
  private readonly hotId: string;

  constructor(o: AgentKitRouteOptions) {
    const addresses = { ...TESTNET_SAUCER, ...(o.addresses ?? {}) };
    this.client = o.exec.client;
    this.hotEvm = o.hotEvm;
    this.hotId = o.hotId;
    this.policy = new LiquidityOsPolicy({ policy: o.policy, hotEvm: o.hotEvm, hotId: o.hotId, addresses, ...(o.isPaused ? { isPaused: o.isPaused } : {}) });
    this.recorder = new ActionRecorderHook(o.db ?? o.exec.db);
    const mirror = o.exec.mirror;
    const tools = createLiquidityOsTools({
      hotId: o.hotId,
      hotEvm: o.hotEvm,
      policy: o.policy,
      addresses,
      ...(o.now ? { now: o.now } : {}),
      ...(mirror
        ? {
            tokenBalance: async (accountId: string, tokenId: string) => {
              const r = await mirror.get<{ tokens?: Array<{ token_id: string; balance: number }> }>(`/accounts/${accountId}/tokens?token.id=${tokenId}`);
              return BigInt(r.tokens?.find((t) => t.token_id === tokenId)?.balance ?? 0);
            },
          }
        : {}),
    });
    this.tools = new Map(tools.map((t) => [t.method, t]));
    this.context = {
      mode: AgentMode.CUSTOM_EXECUTE_TX,
      accountId: o.hotId,
      transactionStrategy: new ExecutorStrategy(o.exec),
      hooks: [this.policy, this.recorder, ...(o.extraHooks ?? [])],
    };
  }

  /** Call a plugin tool directly (full Agent Kit lifecycle: hooks, policies, strategy). Returns the tool result. */
  async call(method: string, args: Record<string, unknown>): Promise<unknown> {
    const tool = this.tools.get(method);
    if (!tool) throw new Error(`liquidityos-saucerswap has no tool ${method}`);
    return tool.execute(this.client, this.context, args);
  }

  async submit(operation: RailOperation, decisionId?: string): Promise<TxOutcome> {
    const rcpt = recipientOf(operation.op);
    if (rcpt !== undefined && rcpt.toLowerCase() !== this.hotEvm.toLowerCase()) {
      throw new Error(`AgentKitRoute: ${operation.kind} pays ${rcpt}, but the route's hot account is ${this.hotEvm}`);
    }
    if ('accountId' in operation.op && operation.op.accountId !== this.hotId) {
      throw new Error(`AgentKitRoute: ${operation.kind} acts for ${operation.op.accountId}, but the route's hot account is ${this.hotId}`);
    }
    const { method, args } = toolCallFor(operation.op, decisionId);
    const result = (await this.call(method, args)) as { raw?: Partial<LiquidityOsRawResult> } | undefined;
    const raw = result && typeof result.raw === 'object' && result.raw !== null ? result.raw : undefined;
    if (raw?.outcome) return raw.outcome;
    throw new AgentKitToolError(method, raw, this.policy.blockFor(args));
  }
}

export function createAgentKitRoute(o: AgentKitRouteOptions): AgentKitRoute {
  return new AgentKitRoute(o);
}
