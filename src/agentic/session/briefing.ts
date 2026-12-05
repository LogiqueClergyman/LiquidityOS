/**
 * Briefing renderer: SessionSnapshot → the first user message, format D' (research/13 §4): minified canonical JSON with
 * sorted keys, `{"c":[…],"r":[[…]]}` tables, short self-describing keys (units in the key suffix; semantics in the
 * system-prompt legend), display rounding by `render`, anonymized (aliases, relative prices, relative hours; NAV in USD
 * stays; no levels, dates, ids or token units — token amounts are shown in USD because units × NAV would reveal the
 * price level). The memory digest is embedded as provided by the memory module (`snap.memory.digestJson`, already
 * anonymized; the anonymizer runs over it again as a safety net). Pure: same snapshot ⇒ same bytes.
 */
import { POOL_FAMILY, type PoolKey, type V2PoolKey } from '../../earn/contract.ts';
import { mandateCheck, navUsd, positionAmounts, valueUsd } from '../../earn/portfolio.ts';
import { DEFAULT_SESSION_LIMITS, type SessionSnapshot, type StandingRule, type TargetSpec } from '../contract.ts';
import { anonymizeString, anonymizeValue, poolAlias } from './anonymize.ts';
import { render } from './canonical.ts';
import { BRIEFING_VERSION } from './prompt.ts';

const POOLS: readonly PoolKey[] = ['v2:9', 'v1:160', 'v2:2', 'v1:156'];
const STEPS_PER_DAY = 288;

export interface BriefingOptions {
  maxInvestigationCalls?: number;
  maxMemoryCalls?: number;
}

/** A standing rule in the model-facing (tool-schema) form: aliases, 0 = off for the optional thresholds. */
export function ruleForModel(r: StandingRule): Record<string, unknown> {
  return {
    pool: poolAlias(r.pool),
    kind: r.kind,
    widthPct: r.widthPct,
    checkSec: r.checkSec,
    delaySec: r.delaySec,
    thresholdPct: r.thresholdPct,
    minIncentiveUsdPerDay: r.minIncentiveUsdPerDay ?? 0,
    exitIfIncentiveBelowUsdPerDay: r.exitIfIncentiveBelowUsdPerDay ?? 0,
    stopLossPctNav: r.stopLossPctNav ?? 0,
    maxFiresPer24h: r.maxFiresPer24h,
    expiresInH: r.expiresInH,
  };
}

/** A target in the model-facing table form. */
export function targetTable(t: TargetSpec): { c: string[]; r: unknown[][] } {
  return { c: ['p', 'w', 'f'], r: t.legs.map((l) => [poolAlias(l.pool), l.widthPct, l.fracNav]) };
}

function sumTail(xs: readonly number[], n: number): number {
  let s = 0;
  for (let i = Math.max(0, xs.length - n); i < xs.length; i++) s += xs[i] ?? 0;
  return s;
}

const pctFromLog = (l: number): number => (Math.exp(l) - 1) * 100;

/** 24-hour σ in % from hourly log returns: rv over the last 168 hours (fewer when not available). */
function sigma24hPct(hourly: readonly number[]): number | null {
  const n = Math.min(168, hourly.length);
  if (n < 6) return null;
  let s = 0;
  for (let i = hourly.length - n; i < hourly.length; i++) s += (hourly[i] ?? 0) ** 2;
  return Math.sqrt((s / n) * 24) * 100;
}

/** Last-24-hours volume vs the median daily volume over the history (1 = normal). */
function volumeIndex(vol5m: readonly number[] | undefined): number | null {
  if (!vol5m || vol5m.length < STEPS_PER_DAY * 2) return null;
  const days: number[] = [];
  for (let end = vol5m.length; end - STEPS_PER_DAY >= 0; end -= STEPS_PER_DAY) {
    let s = 0;
    for (let i = end - STEPS_PER_DAY; i < end; i++) s += vol5m[i] ?? 0;
    days.push(s);
  }
  const last = days[0] ?? 0;
  const sorted = [...days].sort((a, b) => a - b);
  const n = sorted.length;
  const mid = n % 2 === 1 ? (sorted[(n - 1) / 2] ?? 0) : ((sorted[n / 2 - 1] ?? 0) + (sorted[n / 2] ?? 0)) / 2;
  return mid > 0 ? last / mid : null;
}

const hours = (sec: number): number => sec / 3600;

/** The briefing object (before rendering). Exposed for tests and for the citation check's 'B' source. */
export function buildBriefing(snap: SessionSnapshot, opts: BriefingOptions = {}): Record<string, unknown> {
  const S = snap.market.base.S;
  const R = snap.market.R;
  const pot = snap.pot;
  const nav = navUsd(pot, S, R);
  const mand = mandateCheck(pot, S, R, snap.mandate);

  const pos = pot.positions.map((p, i) => {
    const val = valueUsd(positionAmounts(p, S, R), S, R);
    if (p.kind === 'V2') {
      const P = POOL_FAMILY[p.pool] === 'HU' ? S : R;
      return [`P${i + 1}`, poolAlias(p.pool), val, (p.Pa / P - 1) * 100, (p.Pb / P - 1) * 100, p.Pa <= P && P <= p.Pb, null];
    }
    return [`P${i + 1}`, poolAlias(p.pool), val, null, null, null, p.staked];
  });

  const h = snap.history;
  const pools = POOLS.map((k) => {
    const inc = snap.incentives.usdPerDayPer1k[k];
    const trend = snap.incentives.trend[k];
    return [poolAlias(k), volumeIndex(h.vol[k]), inc === undefined ? null : inc * 10, trend && trend.length > 0 ? [...trend] : null];
  });

  const eng = snap.engine;
  const rules = snap.activeRules.map((a) => ({
    id: a.id,
    st: a.status,
    ver: a.version,
    ageH: hours(snap.t - a.createdTs),
    expH: hours(a.expiresTs - snap.t),
    f24: a.fires24h,
    fN: a.firesTotal,
    netUsd: a.netVsHoldUsd,
    rule: ruleForModel(a.rule),
  }));

  let mem: unknown;
  try {
    mem = JSON.parse(snap.memory.digestJson) as unknown;
  } catch {
    mem = snap.memory.digestJson;
  }

  return {
    v: BRIEFING_VERSION,
    ses: {
      n: snap.seq,
      trig: snap.trigger.map(anonymizeString),
      calls: opts.maxInvestigationCalls ?? DEFAULT_SESSION_LIMITS.maxInvestigationCalls,
      memCalls: opts.maxMemoryCalls ?? 3,
      hLast: snap.stats.hoursSinceLastSession,
      done: snap.stats.sessionsSoFar,
    },
    pot: {
      navUsd: nav,
      idle: { aUsd: pot.idle.HBAR * S, bUsd: pot.idle.USDC, cUsd: pot.idle.SAUCE * R * S },
      accUsd: valueUsd(pot.accrued, S, R),
      stake: pot.stakeIdleHbar,
      pos: { c: ['id', 'p', 'valUsd', 'lo', 'hi', 'in', 'stk'], r: pos },
    },
    mand: {
      bTgtPct: snap.mandate.usdTarget * 100,
      bBandPct: snap.mandate.usdBand * 100,
      cCapPct: snap.mandate.sauceCap * 100,
      bPct: mand.usdShare * 100,
      cPct: mand.sauceShare * 100,
      ok: mand.ok,
    },
    risk: { app: snap.risk.appetite, wwLimitPct: snap.risk.worstWeekPctNav, stressLimitPct: snap.risk.stressPctNav, floorUsd: snap.risk.floorUsd },
    mkt: {
      chg: {
        S: { d1Pct: pctFromLog(sumTail(h.sRet, STEPS_PER_DAY)), d7Pct: pctFromLog(sumTail(h.sRet, STEPS_PER_DAY * 7)) },
        R: { d1Pct: pctFromLog(sumTail(h.rRet, STEPS_PER_DAY)), d7Pct: pctFromLog(sumTail(h.rRet, STEPS_PER_DAY * 7)) },
      },
      sig: { S: { sig24Pct: sigma24hPct(h.hourlyS) }, R: { sig24Pct: sigma24hPct(h.hourlyR) } },
      jump: h.containsJump,
      pools: { c: ['p', 'volIdx', 'incBpD', 'incIdx'], r: pools },
    },
    inc: { epH: snap.incentives.hoursToEpoch },
    eng: {
      pref: anonymizeString(eng.id),
      dec: eng.decision,
      tgt: eng.target ? targetTable(eng.target) : null,
      rule: eng.rule ? ruleForModel(eng.rule) : null,
      muPct: eng.meanPctNav,
      wwPct: eng.worstWeekPctNav,
      why: anonymizeString(eng.reason).slice(0, 160),
      opts: {
        c: ['id', 'mu', 'p05', 'ww', 'costUsd', 'ok'],
        r: eng.menu.map((m) => [anonymizeString(m.id), m.meanPctNav, m.p05PctNav, m.worstWeekPctNav, m.costUsd, m.pass]),
      },
    },
    rules,
    mem: { head: snap.memory.head.slice(0, 12), digest: anonymizeValue(mem) },
  };
}

/** The briefing text sent as the first user message (rendered once per session, before the first request). */
export function renderBriefing(snap: SessionSnapshot, opts: BriefingOptions = {}): string {
  return render(anonymizeValue(buildBriefing(snap, opts)));
}

/** Helper for callers that need the V2 pools in alias order (briefing/tests). */
export const V2_POOLS: readonly V2PoolKey[] = ['v2:9', 'v2:2'];
