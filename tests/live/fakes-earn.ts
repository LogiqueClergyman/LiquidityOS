/**
 * SYNTHETIC fakes for the EARNING live hooks / verify tests: the in-memory LiveIO of ./fakes.ts plus a portfolio rail
 * (snapshot across the four testnet twins + a fake plan executor). Every number here is made up.
 */
import type { PortfolioExecution, PortfolioPlan, PortfolioRailSnapshot } from '../../src/exec/mirror-portfolio.ts';
import type { ExecuteMirrorOptions } from '../../src/live/hooks.ts';
import type { EarnLiveIO } from '../../src/live/hooks-earn.ts';
import { mirrorTxIdOf } from '../../src/live/reconcile.ts';
import { tickForP, v2Twin } from '../../src/venues/testnet-pools.ts';
import { fakeIO, type FakeIOOptions } from './fakes.ts';

/** Testnet twin prices: HBAR ~40× the real price, SAUCE ~ the pool-2 twin's own ratio. */
export const TWIN_ST = 2;
export const TWIN_RT = 0.02;

export function portfolioSnap(over: Partial<PortfolioRailSnapshot> = {}): PortfolioRailSnapshot {
  const s: PortfolioRailSnapshot = {
    St: TWIN_ST,
    Rt: TWIN_RT,
    v2Pools: {
      'v2:9': { tick: Math.floor(tickForP(v2Twin('v2:9'), TWIN_ST)), spacing: 60, P: TWIN_ST, liquidity: 10n ** 12n },
      'v2:2': { tick: Math.floor(tickForP(v2Twin('v2:2'), TWIN_RT)), spacing: 60, P: TWIN_RT, liquidity: 10n ** 12n },
    },
    v1Pairs: { 'v1:160': { P: 2.5 }, 'v1:156': { P: 0.018 } },
    hot: { USDC: 300, HBAR: 160, SAUCE: 0 },
    associated: { SAUCE: false, lpNft: true, lp: { 'v1:160': true, 'v1:156': false } },
    v2: [],
    v1: [],
    unknownV2: [],
    staking: { stakedNodeId: null, declineReward: false, pendingRewardHbar: 0 },
    navUsdc: 0,
    fetchedAt: 0,
    ...over,
  };
  s.navUsdc = s.hot.USDC + s.hot.HBAR * s.St + s.hot.SAUCE * s.Rt * s.St;
  return s;
}

export type FakeEarnIO = ReturnType<typeof fakeIO> &
  EarnLiveIO & {
    pcalls: { snapshot: number; execute: Array<{ plan: PortfolioPlan; decisionId: string; opts: ExecuteMirrorOptions | undefined }> };
    pstate: { snap: PortfolioRailSnapshot; status: PortfolioExecution['status'] };
  };

export function fakeEarnIO(o: FakeIOOptions & { psnap?: PortfolioRailSnapshot; pstatus?: PortfolioExecution['status'] } = {}): FakeEarnIO {
  const io = fakeIO(o);
  const pcalls: FakeEarnIO['pcalls'] = { snapshot: 0, execute: [] };
  const pstate: FakeEarnIO['pstate'] = { snap: o.psnap ?? portfolioSnap(), status: o.pstatus ?? 'executed' };
  let n = 0;
  return Object.assign(io, {
    pcalls,
    pstate,
    async portfolioRailSnapshot(): Promise<PortfolioRailSnapshot> {
      pcalls.snapshot += 1;
      return pstate.snap;
    },
    async executePortfolioMirror(plan: PortfolioPlan, decisionId: string, opts?: ExecuteMirrorOptions): Promise<PortfolioExecution> {
      pcalls.execute.push({ plan, decisionId, opts });
      const ok = pstate.status === 'executed';
      const outcomes = plan.steps.map((st, i) => {
        n += 1;
        const txId = `0.0.7@${Math.floor(io.nowSec())}.${String(900_000 + n).padStart(9, '0')}`;
        const status = ok || i === 0 ? 'SUCCESS' : 'CONTRACT_REVERT_EXECUTED';
        io.txs.set(txId, status);
        return { step: `mirror_${st.kind.replace('-', '_')}`, txId, hashscan: `https://hashscan.io/testnet/transaction/${mirrorTxIdOf(txId)}`, status, ...(status === 'SUCCESS' ? {} : { error: status }) };
      });
      return { status: ok ? 'executed' : outcomes.length > 1 ? 'partial' : 'failed', via: opts?.via ?? 'agentkit', txIds: outcomes.map((x) => x.txId), outcomes, after: pstate.snap };
    },
  });
}
