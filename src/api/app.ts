/**
 * Read API and dashboard host (PRD §8).
 *
 * Everything is read-only over SQLite except the two authenticated control endpoints
 * (POST /api/control/pause|resume → fetch_state 'paused' = '1' | '0').
 *
 * Labels (PRD §7): the paper book is MAINNET SHADOW (PAPER) in USD, testnet transactions are
 * LIVE TESTNET (economically meaningless values), replays are REPLAY. Nothing here calls a
 * paper or replay result "profit".
 *
 * JSON columns are written by other components and may be missing, partial or malformed: every
 * field is read defensively (num/str/bool helpers; json_extract only behind json_valid).
 *
 * Earning mode (research/12): runs whose params_json.earning.enabled is true expose agentMode 'earning' (else
 * 'base'); /api/state adds an `earning` block (pot per pool, idle per asset, attribution, mandate shares vs
 * limits, incentive epoch, last adjustments, candidate components), /api/marks adds R / incentives / staking /
 * mandate shares per point, /api/cycles/:id an `earning` drill-down. Read-only: no force-trade endpoint.
 *
 * Agent mode (research/17; params_json.earning.decider): /api/state and /api/runs expose `decider` ('engine' | 'agent')
 * and `appetite`; /api/state adds an `agent` block (latest session with its tool calls, decision, validation,
 * justification + citations, cost; standing rules; memory digest; deviations from the engine choice and their realized
 * value; weekly risk budget used vs limit); /api/sessions?run= lists sessions, /api/sessions/:id serves one session's
 * PUBLIC transcript records (thinking only as hashes). See ./agent-view.ts.
 *
 * Units: cycles.ts / book_marks.ts are unix seconds and are returned as-is (`ts`). Columns stored
 * in milliseconds (receipts, actions, schedules, llm_calls) are returned as `*Ms`; runs and
 * grades timestamps are normalized to ms with a seconds/milliseconds heuristic.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { Hono, type Context } from 'hono';
import { cors } from 'hono/cors';
import { utcDay } from '../agent/budget.ts';
import { TESTNET } from '../config/constants.ts';
import { env, ROOT, type Env } from '../config/env.ts';
import { DEFAULT_POLICY, policyLimits } from '../policy/config.ts';
import { appliedAgentConfig, CONFIG_DEFAULTS_FALLBACK, ConfigVersionConflict, configLimits, effectiveAgentConfig, readStoredAgentConfig, validateAgentConfigPatch, writeAgentConfig, type AgentConfig, type ConfigContext } from '../config/agent-config.ts';
import { profileNames } from '../config/llm-profile.ts';
import { getState, setState, type DB } from '../store/db.ts';
import { agentModeOf, EARN_LABEL, earnCycleView, earnStateView, paramsEarning } from './earn-view.ts';
import { AGENT_LABEL, agentParamsOf, agentStateView, sessionDetail, sessionList, sessionView } from './agent-view.ts';

// ---------------------------------------------------------------------------------------------
// Options, labels
// ---------------------------------------------------------------------------------------------

export interface AppOptions {
  /** Control token; overrides env().CONTROL_TOKEN. null or '' disables the control API (403). */
  controlToken?: string | null;
  /** Daily LLM budget shown next to today's spend; overrides env().LLM_DAILY_BUDGET_USD. */
  llmDailyBudgetUsd?: number | null;
  /** Public account ids (default config/testnet.accounts.json). */
  accountsFile?: string;
  /** Classic live dashboard directory (default web/), served at /classic. */
  webRoot?: string;
  /** Web app directory (default app/), served at / (judge views + live mode + owner config). */
  appRoot?: string;
  /** Clock, unix ms (LLM spend "today", schedule expiry). */
  now?: () => number;
  /** Agent-config context (network, profiles, defaults); default: env + config/frozen-agent-params.json. */
  agentConfigContext?: () => ConfigContext;
}

export const LABELS = { live: 'LIVE TESTNET', shadow: 'MAINNET SHADOW (PAPER)', replay: 'REPLAY' } as const;

const HASHSCAN = TESTNET.hashscan;
const MIRROR = TESTNET.mirror;
const ENTITY = /^\d+\.\d+\.\d+$/;
/** Forecast band used for the "within band" check: [p05, p95]. */
const BAND_LO = 0.05;
const BAND_HI = 0.95;
const MAX_MARK_POINTS = 2000;

// ---------------------------------------------------------------------------------------------
// Defensive readers
// ---------------------------------------------------------------------------------------------

type Row = Record<string, unknown>;

const isObj = (v: unknown): v is Row => typeof v === 'object' && v !== null && !Array.isArray(v);
const obj = (v: unknown): Row => (isObj(v) ? v : {});

function num(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

const str = (v: unknown): string | null => (typeof v === 'string' ? v : typeof v === 'number' && Number.isFinite(v) ? String(v) : null);

function bool(v: unknown): boolean | null {
  if (typeof v === 'boolean') return v;
  if (v === 1 || v === '1' || v === 'true') return true;
  if (v === 0 || v === '0' || v === 'false') return false;
  return null;
}

function strArr(v: unknown, max = 50): string[] {
  if (typeof v === 'string') return v ? [v] : [];
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const x of v.slice(0, max)) {
    if (typeof x === 'string') out.push(x);
    else if (typeof x === 'number' || typeof x === 'boolean') out.push(String(x));
    else if (x !== null && x !== undefined) out.push(JSON.stringify(x));
  }
  return out;
}

function parseJson(v: unknown): unknown {
  if (typeof v !== 'string' || v === '') return null;
  try {
    return JSON.parse(v) as unknown;
  } catch {
    return null;
  }
}

/** A JSON array stored as text (json_extract of an array) or a scalar string → string[]. */
function jsonStrArr(v: unknown): string[] {
  if (typeof v !== 'string') return strArr(v);
  const p = parseJson(v);
  return p === null ? (v ? [v] : []) : strArr(p);
}

/** Unix seconds or milliseconds → milliseconds (values above 1e11 are taken as ms). */
function toMs(v: unknown): number | null {
  const n = num(v);
  if (n === null) return null;
  return Math.abs(n) > 1e11 ? n : n * 1000;
}

const mean = (xs: number[]): number | null => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? (s[mid] ?? null) : ((s[mid - 1] ?? 0) + (s[mid] ?? 0)) / 2;
}

const nonNull = <T>(x: T | null | undefined): x is T => x !== null && x !== undefined;

function intParam(v: string | undefined, def: number, min: number, max: number): number {
  if (v === undefined || v.trim() === '') return def;
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

const truthyParam = (v: string | undefined): boolean => v === '1' || v === 'true' || v === 'yes';

/** Defense in depth: never serve anything that looks like a credential, even if a writer stored one. */
const SECRET_KEY = /(apikey|secret|password|passphrase|privatekey|agentkey|operatorkey|ownerkey|controltoken|accesstoken|authorization|bearer|mnemonic)/;

function redact(v: unknown, depth = 0): unknown {
  if (depth > 12) return null;
  if (Array.isArray(v)) return v.map((x) => redact(x, depth + 1));
  if (!isObj(v)) return v;
  const out: Row = {};
  for (const [k, x] of Object.entries(v)) {
    out[k] = SECRET_KEY.test(k.toLowerCase().replace(/[^a-z]/g, '')) ? '[redacted]' : redact(x, depth + 1);
  }
  return out;
}

const safeUrl = (v: unknown): string | null => (typeof v === 'string' && /^https:\/\/[^\s"'<>]+$/.test(v) ? v : null);

// ---------------------------------------------------------------------------------------------
// Links
// ---------------------------------------------------------------------------------------------

/** "0.0.x@s.n[?scheduled][/nonce]" or "0.0.x-s-n" → mirror form "0.0.x-s-nnnnnnnnn"; null if not a tx id. */
export function mirrorTxId(txId: string): string | null {
  const base = txId.trim().replace(/\?scheduled.*$/, '').replace(/\/\d+$/, '');
  const sdk = /^(\d+\.\d+\.\d+)@(\d+)\.(\d+)$/.exec(base);
  if (sdk) return `${sdk[1]}-${sdk[2]}-${(sdk[3] ?? '').padStart(9, '0')}`;
  const mir = /^(\d+\.\d+\.\d+)-(\d+)-(\d+)$/.exec(base);
  if (mir) return `${mir[1]}-${mir[2]}-${(mir[3] ?? '').padStart(9, '0')}`;
  return null;
}

function txUrl(txId: string | null): string | null {
  if (!txId) return null;
  const m = mirrorTxId(txId);
  return m ? `${HASHSCAN}/transaction/${m}` : null;
}
const entityUrl = (kind: 'topic' | 'schedule' | 'account', id: string | null): string | null => (id && ENTITY.test(id) ? `${HASHSCAN}/${kind}/${id}` : null);
const mirrorMessageUrl = (topic: string | null, seq: number | null): string | null =>
  topic && ENTITY.test(topic) && seq !== null && Number.isInteger(seq) ? `${MIRROR}/api/v1/topics/${topic}/messages/${seq}` : null;

// ---------------------------------------------------------------------------------------------
// Evaluation / decision / policy / rail / position views
// ---------------------------------------------------------------------------------------------

export interface CandidateRow {
  id: string;
  kind: string | null;
  description: string | null;
  widthPct: number | null;
  side: string | null;
  deployFraction: number | null;
  feasible: boolean | null;
  infeasibleReason: string | null;
  score: number | null;
  dHoldUsd: number | null;
  meanRelPnlUsd: number | null;
  cvar5RelPnlUsd: number | null;
  p05: number | null;
  p50: number | null;
  p95: number | null;
  pExit: number | null;
  expectedFeesUsd: number | null;
  switchCostUsd: number | null;
  notes: string[];
  isBest: boolean;
  isHold: boolean;
  isChosen: boolean;
  isEngineChoice: boolean;
  /** score − holdScore > bufferUsd (null when not computable). */
  clearsBuffer: boolean | null;
}

function evaluationMeta(ev: Row) {
  const holdId = str(ev.holdId);
  const bestId = str(ev.bestId);
  const recommendation = str(ev.recommendation);
  return {
    engineVersion: str(ev.engineVersion),
    seed: str(ev.seed),
    ts: num(ev.ts),
    sigma24h: num(ev.sigma24h),
    sigmaSources: isObj(ev.sigmaSources) ? Object.fromEntries(Object.entries(ev.sigmaSources).filter(([, v]) => num(v) !== null)) : null,
    confidence: str(ev.confidence),
    noiseUsd: num(ev.noiseUsd),
    bufferUsd: num(ev.bufferUsd),
    holdId,
    bestId,
    recommendation,
    engineChoiceId: recommendation === 'SWITCH' ? bestId : holdId,
  };
}

/** Merge evaluation.candidates and evaluation.scores by id (engine order; scores-only ids appended). */
export function candidateRows(evRaw: unknown, chosen: string | null): CandidateRow[] {
  const ev = obj(evRaw);
  const meta = evaluationMeta(ev);
  const cands = Array.isArray(ev.candidates) ? ev.candidates.filter(isObj) : [];
  const scores = Array.isArray(ev.scores) ? ev.scores.filter(isObj) : [];
  const scoreById = new Map<string, Row>();
  for (const s of scores) {
    const id = str(s.candidateId) ?? str(s.id);
    if (id) scoreById.set(id, s);
  }
  const ids: string[] = [];
  const candById = new Map<string, Row>();
  for (const c of cands) {
    const id = str(c.id);
    if (id && !candById.has(id)) {
      candById.set(id, c);
      ids.push(id);
    }
  }
  for (const id of scoreById.keys()) if (!candById.has(id)) ids.push(id);
  const holdScore = meta.holdId ? num(scoreById.get(meta.holdId)?.score) : null;
  return ids.map((id) => {
    const c = candById.get(id) ?? {};
    const s = scoreById.get(id) ?? {};
    const score = num(s.score);
    const dHold = score !== null && holdScore !== null ? score - holdScore : null;
    return {
      id,
      kind: str(c.kind),
      description: str(c.description),
      widthPct: num(c.widthPct),
      side: str(c.side),
      deployFraction: num(c.deployFraction),
      feasible: bool(s.feasible),
      infeasibleReason: str(s.infeasibleReason),
      score,
      dHoldUsd: dHold,
      meanRelPnlUsd: num(s.meanRelPnlUsd),
      cvar5RelPnlUsd: num(s.cvar5RelPnlUsd),
      p05: num(s.p05),
      p50: num(s.p50),
      p95: num(s.p95),
      pExit: num(s.pExit),
      expectedFeesUsd: num(s.expectedFeesUsd),
      switchCostUsd: num(s.switchCostUsd),
      notes: strArr(s.notes, 20),
      isBest: id === meta.bestId,
      isHold: id === meta.holdId,
      isChosen: chosen !== null && id === chosen,
      isEngineChoice: id === meta.engineChoiceId,
      clearsBuffer: dHold !== null && meta.bufferUsd !== null && id !== meta.holdId ? dHold > meta.bufferUsd : null,
    };
  });
}

function decisionView(raw: unknown, full: boolean) {
  if (!isObj(raw)) return null;
  const out = obj(raw.output);
  const val = obj(raw.validation);
  const base = {
    action: str(out.action),
    candidateId: str(out.candidateId),
    justification: str(out.justification),
    riskNotes: strArr(out.riskNotes, 10),
    anomalyFlags: strArr(out.anomalyFlags, 10),
    source: str(raw.source),
    provider: str(raw.provider),
    model: str(raw.model),
    costUsd: num(raw.costUsd),
    latencyMs: num(raw.latencyMs),
    agreedWithEngine: bool(raw.agreedWithEngine),
    engineBestId: str(raw.engineBestId),
    engineChoiceId: str(raw.engineChoiceId),
    validation: { ok: bool(val.ok), reasons: strArr(val.reasons, 20), warnings: strArr(val.warnings, 20) },
    stopReason: str(raw.stopReason),
    promptHash: str(raw.promptHash),
    outputHash: str(raw.outputHash),
  };
  if (!full) return base;
  const prompt = obj(raw.prompt);
  return {
    ...base,
    citedFigures: isObj(out.citedFigures) ? Object.fromEntries(Object.entries(out.citedFigures).filter(([, v]) => num(v) !== null)) : {},
    usage: isObj(raw.usage) ? raw.usage : null,
    calls: Array.isArray(raw.calls) ? raw.calls.filter(isObj).slice(0, 10) : [],
    prompt: { system: str(prompt.system), user: str(prompt.user) },
    rawText: str(raw.rawText),
  };
}

export interface PolicyCheck {
  name: string;
  pass: boolean | null;
  detail: string;
}

const FLAG_NAMES: Record<string, string> = {
  paused: 'Not paused',
  staleData: 'Fresh data',
  oracleUnavailable: 'Oracle available',
  oracleDivergence: 'Oracle agrees with pool',
  cooldownActive: 'Cooldown passed',
  lowGas: 'Gas reserve',
  newActionsAllowed: 'New actions allowed',
};

const CHECK_NAMES: Record<string, string> = {
  pre: 'Pre-decision gate (freshness, oracle, cooldown, gas)',
  preDecision: 'Pre-decision gate (freshness, oracle, cooldown, gas)',
  action: 'Action checks (caps, allowlist, min-outs, slippage)',
  actionChecks: 'Action checks (caps, allowlist, min-outs, slippage)',
  gate: 'Policy gate',
};

/** Normalize policy_json (several plausible shapes) into checks + a PASS/REJECT label. */
export function policyView(raw: unknown) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'string') {
    const pass = raw === 'PASS' ? true : raw.startsWith('REJECT') ? false : null;
    return { status: pass === true ? 'PASS' : pass === false ? 'REJECT' : 'UNKNOWN', label: raw, pass, reasons: [] as string[], flags: [] as string[], checks: [] as PolicyCheck[], requiresTopUp: null, topUpHbar: null, metrics: {} as Record<string, number> };
  }
  const o = obj(raw);
  const checks: PolicyCheck[] = [];
  const reasons: string[] = strArr(o.reasons, 30);
  const flags = new Set<string>(Array.isArray(o.flags) ? strArr(o.flags) : []);
  let metrics: Record<string, number> = {};
  const addMetrics = (m: unknown): void => {
    if (isObj(m)) for (const [k, v] of Object.entries(m)) if (num(v) !== null) metrics[k] = num(v) as number;
  };
  addMetrics(o.metrics);
  let requiresTopUp = bool(o.requiresTopUp);
  let topUpHbar = num(o.topUpHbar);
  for (const key of Object.keys(CHECK_NAMES)) {
    const sub = o[key];
    if (!isObj(sub)) continue;
    const subReasons = strArr(sub.reasons, 30);
    checks.push({ name: CHECK_NAMES[key] ?? key, pass: bool(sub.pass), detail: subReasons.join('; ') });
    for (const r of subReasons) if (!reasons.includes(r)) reasons.push(r);
    for (const f of strArr(sub.flags)) flags.add(f);
    addMetrics(sub.metrics);
    requiresTopUp ??= bool(sub.requiresTopUp);
    topUpHbar ??= num(sub.topUpHbar);
  }
  if (Array.isArray(o.checks)) {
    for (const ch of o.checks.filter(isObj).slice(0, 40)) {
      checks.push({ name: str(ch.name) ?? str(ch.id) ?? 'check', pass: bool(ch.pass) ?? bool(ch.ok), detail: str(ch.detail) ?? strArr(ch.reasons).join('; ') });
    }
  }
  const flagRecord = isObj(o.policyFlags) ? o.policyFlags : isObj(o.flags) ? o.flags : null;
  if (flagRecord) {
    for (const [k, v] of Object.entries(flagRecord)) {
      const b = bool(v);
      if (b === null) continue;
      const pass = k === 'newActionsAllowed' ? b : !b;
      checks.push({ name: FLAG_NAMES[k] ?? k, pass, detail: '' });
      if (!pass && k !== 'newActionsAllowed') flags.add(k);
    }
  }
  let label = str(o.policy) ?? str(o.summary) ?? str(o.label) ?? str(o.result);
  let pass = bool(o.pass);
  if (pass === null && label) pass = label === 'PASS' ? true : label.startsWith('REJECT') ? false : null;
  if (pass === null && checks.some((c) => c.pass !== null)) pass = checks.every((c) => c.pass !== false);
  if (!label && pass !== null) {
    const codes = [...new Set(reasons.map((r) => (r.split(':')[0] ?? r).trim()).filter(Boolean))];
    label = pass ? 'PASS' : `REJECT:${codes.join(',') || 'UNSPECIFIED'}`;
  }
  if (Object.keys(metrics).length > 30) metrics = Object.fromEntries(Object.entries(metrics).slice(0, 30));
  return { status: pass === true ? 'PASS' : pass === false ? 'REJECT' : 'UNKNOWN', label, pass, reasons, flags: [...flags], checks, requiresTopUp, topUpHbar, metrics };
}

interface RailTx {
  txId: string | null;
  kind: string | null;
  status: string | null;
  url: string | null;
}

/** Normalize rail_json (testnet mirror of the decision) into a tx list with HashScan links. */
export function railView(raw: unknown) {
  if (!isObj(raw) && !Array.isArray(raw)) return null;
  const o = isObj(raw) ? raw : {};
  const txs: RailTx[] = [];
  const seen = new Set<string>();
  const push = (t: RailTx): void => {
    const key = t.txId ?? t.url ?? '';
    if (key && seen.has(key)) return;
    if (key) seen.add(key);
    txs.push(t);
  };
  const fromItem = (it: unknown): void => {
    if (typeof it === 'string') push({ txId: it, kind: null, status: null, url: txUrl(it) });
    else if (isObj(it)) {
      const txId = str(it.txId) ?? str(it.tx_id) ?? str(it.transactionId) ?? str(it.mirrorTxId);
      push({ txId, kind: str(it.kind) ?? str(it.step) ?? str(it.name), status: str(it.status) ?? str(it.result), url: safeUrl(it.hashscan) ?? txUrl(txId) });
    }
  };
  const lists = Array.isArray(raw) ? [raw] : [o.txs, o.transactions, o.actions, o.steps, o.txIds];
  for (const l of lists) if (Array.isArray(l)) l.slice(0, 50).forEach(fromItem);
  return {
    status: str(o.status),
    mode: str(o.mode),
    note: str(o.note) ?? str(o.reason) ?? str(o.message),
    error: str(o.error),
    txs,
  };
}

function bookStateOf(v: unknown): Row | null {
  const looks = (s: unknown): s is Row => isObj(s) && (isObj(s.v2) || isObj(s.v1) || num(s.hbar) !== null || num(s.usdc) !== null);
  if (looks(v)) return v;
  if (!isObj(v)) return null;
  for (const k of ['book', 'bookState', 'state', 'position']) {
    const s = v[k];
    if (looks(s)) return s;
  }
  return null;
}

const p4 = (x: number): string => String(Number(x.toPrecision(4)));
const r0 = (x: number): string => Math.round(x).toLocaleString('en-US');

/** Describe a BookState (contract.ts) at price S: range, composition (closed-form amounts), in-range status. */
export function positionView(stateRaw: unknown, S: number | null, inRangeCol: unknown) {
  const st = bookStateOf(stateRaw);
  if (!st) return null;
  const idleHbar = num(st.hbar) ?? 0;
  const idleUsdc = num(st.usdc) ?? 0;
  const feesHbar = num(st.feesHbar) ?? 0;
  const feesUsdc = num(st.feesUsdc) ?? 0;
  const v2o = obj(st.v2);
  const Sa = num(v2o.Sa);
  const Sb = num(v2o.Sb);
  const L2 = num(v2o.L);
  const v2 = Sa !== null && Sb !== null && L2 !== null && Sa > 0 && Sb > Sa && L2 > 0 ? { Sa, Sb, L: L2 } : null;
  const L1 = num(obj(st.v1).L);
  const v1 = L1 !== null && L1 > 0 ? { L: L1 } : null;
  const price = S !== null && S > 0 ? S : null;
  let posHbar = 0;
  let posUsdc = 0;
  if (price !== null) {
    if (v2) {
      const { Sa: a, Sb: b, L } = v2;
      if (price <= a) posHbar += L * (1 / Math.sqrt(a) - 1 / Math.sqrt(b));
      else if (price >= b) posUsdc += L * (Math.sqrt(b) - Math.sqrt(a));
      else {
        posHbar += L * (1 / Math.sqrt(price) - 1 / Math.sqrt(b));
        posUsdc += L * (Math.sqrt(price) - Math.sqrt(a));
      }
    }
    if (v1) {
      posHbar += v1.L / Math.sqrt(price);
      posUsdc += v1.L * Math.sqrt(price);
    }
  }
  const inRange = v2 ? (price !== null ? price >= v2.Sa && price <= v2.Sb : bool(inRangeCol)) : v1 ? true : bool(inRangeCol);
  const halfWidthPct = v2 ? (v2.Sb - v2.Sa) / (v2.Sb + v2.Sa) : null;
  const kind = v2 && v1 ? 'V2+V1' : v2 ? 'V2' : v1 ? 'V1' : 'IDLE';
  const parts: string[] = [];
  if (v2) parts.push(`V2 range $${p4(v2.Sa)}–$${p4(v2.Sb)} (±${((halfWidthPct ?? 0) * 100).toFixed(1)}%)`);
  if (v1) parts.push('V1 full range');
  if (!v2 && !v1) parts.push('All idle (reserve)');
  if (price !== null && (v2 || v1)) parts.push(`in position ≈ ${r0(posHbar)} HBAR + ${r0(posUsdc)} USDC`);
  if (idleHbar || idleUsdc) parts.push(`idle ${r0(idleHbar)} HBAR + ${r0(idleUsdc)} USDC`);
  return {
    kind,
    description: parts.join(' · '),
    inRange,
    priceUsd: price,
    range: v2
      ? {
          low: v2.Sa,
          high: v2.Sb,
          center: Math.sqrt(v2.Sa * v2.Sb),
          halfWidthPct,
          distToLowerPct: price !== null ? (price - v2.Sa) / price : null,
          distToUpperPct: price !== null ? (v2.Sb - price) / price : null,
        }
      : null,
    positionHbar: price !== null ? posHbar : null,
    positionUsdc: price !== null ? posUsdc : null,
    idleHbar,
    idleUsdc,
    feesUsd: price !== null ? feesHbar * price + feesUsdc : null,
    costsUsd: num(st.costsUsd),
    valueUsd: price !== null ? (idleHbar + posHbar + feesHbar) * price + idleUsdc + posUsdc + feesUsdc : null,
    v2,
    v1,
  };
}

// ---------------------------------------------------------------------------------------------
// Cycles
// ---------------------------------------------------------------------------------------------

const jx = (col: string, path: string): string => `CASE WHEN json_valid(${col}) THEN json_extract(${col}, '${path}') END`;

/** Compact projection: big JSON blobs are read with json_extract, never shipped whole. */
const CYCLE_SUMMARY_SELECT = `
SELECT c.id, c.run_id, c.seq, c.ts, c.s, c.oracle_s, c.triggered, c.chosen, c.action,
  c.nav_usd, c.hold_nav_usd, c.unmanaged_nav_usd, c.receipt_seq, c.snapshot_hash, c.policy_json, c.rail_json,
  ${jx('c.decision_json', '$.source')} AS d_source,
  ${jx('c.decision_json', '$.provider')} AS d_provider,
  ${jx('c.decision_json', '$.model')} AS d_model,
  ${jx('c.decision_json', '$.output.action')} AS d_action,
  ${jx('c.decision_json', '$.output.candidateId')} AS d_candidate,
  ${jx('c.decision_json', '$.output.justification')} AS d_justification,
  ${jx('c.decision_json', '$.output.anomalyFlags')} AS d_flags,
  ${jx('c.decision_json', '$.validation.ok')} AS d_valid,
  ${jx('c.decision_json', '$.agreedWithEngine')} AS d_agreed,
  ${jx('c.decision_json', '$.costUsd')} AS d_cost,
  ${jx('c.evaluation_json', '$.recommendation')} AS e_rec,
  ${jx('c.evaluation_json', '$.bestId')} AS e_best,
  ${jx('c.evaluation_json', '$.holdId')} AS e_hold,
  ${jx('c.evaluation_json', '$.bufferUsd')} AS e_buffer,
  ${jx('c.evaluation_json', '$.confidence')} AS e_conf,
  ${jx('c.evaluation_json', '$.sigma24h')} AS e_sigma,
  g.regret_usd AS g_regret, g.forecast_percentile AS g_pct, g.chosen_realized_usd AS g_chosen,
  g.hold_realized_usd AS g_hold, g.unmanaged_realized_usd AS g_unmanaged, g.best_hindsight_id AS g_best, g.exited_range AS g_exited
FROM cycles c LEFT JOIN grades g ON g.cycle_id = c.id`;

const withinBand = (p: number | null): boolean | null => (p === null ? null : p >= BAND_LO && p <= BAND_HI);

function cycleSummary(r: Row) {
  const nav = num(r.nav_usd);
  const hold = num(r.hold_nav_usd);
  const unmanaged = num(r.unmanaged_nav_usd);
  const policy = policyView(parseJson(r.policy_json) ?? (typeof r.policy_json === 'string' && /^(PASS|REJECT)/.test(r.policy_json) ? r.policy_json : null));
  const rail = railView(parseJson(r.rail_json));
  const pct = num(r.g_pct);
  const graded = r.g_regret !== null && r.g_regret !== undefined;
  const receiptSeq = num(r.receipt_seq);
  return {
    id: str(r.id),
    runId: str(r.run_id),
    seq: num(r.seq),
    ts: num(r.ts),
    s: num(r.s),
    oracleS: num(r.oracle_s),
    triggered: bool(r.triggered),
    action: str(r.action),
    chosen: str(r.chosen),
    navUsd: nav,
    holdNavUsd: hold,
    unmanagedNavUsd: unmanaged,
    vsHoldUsd: nav !== null && hold !== null ? nav - hold : null,
    vsUnmanagedUsd: nav !== null && unmanaged !== null ? nav - unmanaged : null,
    snapshotHash: str(r.snapshot_hash),
    receiptSeq,
    decision: {
      source: str(r.d_source),
      provider: str(r.d_provider),
      model: str(r.d_model),
      action: str(r.d_action),
      candidateId: str(r.d_candidate),
      justification: str(r.d_justification),
      anomalyFlags: jsonStrArr(r.d_flags),
      validationOk: bool(r.d_valid),
      agreedWithEngine: bool(r.d_agreed),
      costUsd: num(r.d_cost),
    },
    engine: {
      recommendation: str(r.e_rec),
      bestId: str(r.e_best),
      holdId: str(r.e_hold),
      bufferUsd: num(r.e_buffer),
      confidence: str(r.e_conf),
      sigma24h: num(r.e_sigma),
    },
    policy: policy ? { status: policy.status, label: policy.label } : null,
    txCount: rail?.txs.length ?? 0,
    grade: graded
      ? {
          regretUsd: num(r.g_regret),
          forecastPercentile: pct,
          withinBand: withinBand(pct),
          chosenRealizedUsd: num(r.g_chosen),
          holdRealizedUsd: num(r.g_hold),
          unmanagedRealizedUsd: num(r.g_unmanaged),
          bestHindsightId: str(r.g_best),
          exitedRange: bool(r.g_exited),
        }
      : null,
  };
}

/** Per-candidate realized values from grades.json (several plausible shapes). */
export function realizedMap(raw: unknown, knownIds: ReadonlySet<string>): Map<string, number> {
  const m = new Map<string, number>();
  const valueOf = (x: unknown): number | null => {
    const n = num(x);
    if (n !== null) return n;
    const o = obj(x);
    return num(o.realizedUsd) ?? num(o.realized) ?? num(o.realizedRelPnlUsd) ?? num(o.relPnlUsd) ?? num(o.value) ?? num(o.usd);
  };
  const visit = (x: unknown, onlyKnown: boolean): void => {
    if (Array.isArray(x)) {
      for (const it of x) {
        const o = obj(it);
        const id = str(o.candidateId) ?? str(o.id);
        const v = valueOf(o);
        if (id && v !== null) m.set(id, v);
      }
    } else if (isObj(x)) {
      for (const [k, v] of Object.entries(x)) {
        if (onlyKnown && !knownIds.has(k)) continue;
        const n = valueOf(v);
        if (n !== null) m.set(k, n);
      }
    }
  };
  const o = obj(raw);
  const nested = o.realized ?? o.realizedUsd ?? o.perCandidate ?? o.candidates ?? o.counterfactual ?? o.counterfactuals ?? o.values;
  if (nested !== undefined && nested !== null) visit(nested, false);
  else visit(raw, true);
  return m;
}

function gradeView(g: Row | undefined) {
  if (!g) return null;
  const pct = num(g.forecast_percentile);
  return {
    cycleId: str(g.cycle_id),
    runId: str(g.run_id),
    gradedAtMs: toMs(g.graded_at),
    horizonEnd: num(g.horizon_end),
    horizonEndMs: toMs(g.horizon_end),
    chosen: str(g.chosen),
    chosenRealizedUsd: num(g.chosen_realized_usd),
    holdRealizedUsd: num(g.hold_realized_usd),
    unmanagedRealizedUsd: num(g.unmanaged_realized_usd),
    bestHindsightId: str(g.best_hindsight_id),
    bestHindsightUsd: num(g.best_hindsight_usd),
    regretUsd: num(g.regret_usd),
    forecastPercentile: pct,
    withinBand: withinBand(pct),
    exitedRange: bool(g.exited_range),
    forecastPExit: num(g.forecast_p_exit),
  };
}

// ---------------------------------------------------------------------------------------------
// Calibration
// ---------------------------------------------------------------------------------------------

const EXIT_BIN_EDGES = [0, 0.2, 0.4, 0.6, 0.8, 1.0000001];

/** Calibration over graded decisions (PRD §7): regret, forecast band coverage, exit-probability reliability. */
export function calibration(rows: Row[]) {
  const regrets = rows.map((r) => num(r.regret_usd)).filter(nonNull);
  const pcts = rows.map((r) => num(r.forecast_percentile)).filter((p): p is number => p !== null && p >= 0 && p <= 1);
  const hist = Array.from({ length: 10 }, () => 0);
  for (const p of pcts) hist[Math.min(9, Math.floor(p * 10))] = (hist[Math.min(9, Math.floor(p * 10))] ?? 0) + 1;
  const within = pcts.filter((p) => p >= BAND_LO && p <= BAND_HI).length;
  const pairs = rows.flatMap((r) => {
    const p = num(r.forecast_p_exit);
    const e = bool(r.exited_range);
    return p !== null && e !== null && p >= 0 && p <= 1 ? [{ p, e: e ? 1 : 0 }] : [];
  });
  const bins = EXIT_BIN_EDGES.slice(0, -1).map((lo, i) => {
    const hi = EXIT_BIN_EDGES[i + 1] ?? 1;
    const inBin = pairs.filter((x) => x.p >= lo && x.p < hi);
    return { lo, hi: Math.min(1, hi), n: inBin.length, meanForecast: mean(inBin.map((x) => x.p)), observedRate: mean(inBin.map((x) => x.e)) };
  });
  const diff = (a: string, b: string) => {
    const ds = rows.flatMap((r) => {
      const x = num(r[a]);
      const y = num(r[b]);
      return x !== null && y !== null ? [x - y] : [];
    });
    return { n: ds.length, meanUsd: mean(ds), totalUsd: ds.length ? ds.reduce((s, d) => s + d, 0) : null, notWorseShare: ds.length ? ds.filter((d) => d >= 0).length / ds.length : null };
  };
  const hits = rows.filter((r) => str(r.best_hindsight_id) !== null && str(r.best_hindsight_id) === str(r.chosen)).length;
  return {
    n: rows.length,
    regret: {
      n: regrets.length,
      meanUsd: mean(regrets),
      medianUsd: median(regrets),
      maxUsd: regrets.length ? Math.max(...regrets) : null,
      totalUsd: regrets.length ? regrets.reduce((a, b) => a + b, 0) : null,
    },
    band: {
      lo: BAND_LO,
      hi: BAND_HI,
      n: pcts.length,
      withinShare: pcts.length ? within / pcts.length : null,
      expectedShare: BAND_HI - BAND_LO,
      belowShare: pcts.length ? pcts.filter((p) => p < BAND_LO).length / pcts.length : null,
      aboveShare: pcts.length ? pcts.filter((p) => p > BAND_HI).length / pcts.length : null,
      meanPercentile: mean(pcts),
    },
    percentileHistogram: hist,
    exit: {
      n: pairs.length,
      meanForecast: mean(pairs.map((x) => x.p)),
      observedRate: mean(pairs.map((x) => x.e)),
      brier: pairs.length ? (mean(pairs.map((x) => (x.p - x.e) ** 2)) ?? null) : null,
      bins,
    },
    vsHold: diff('chosen_realized_usd', 'hold_realized_usd'),
    vsUnmanaged: diff('chosen_realized_usd', 'unmanaged_realized_usd'),
    hindsightBestShare: rows.length ? hits / rows.length : null,
  };
}

// ---------------------------------------------------------------------------------------------
// Runs
// ---------------------------------------------------------------------------------------------

const RUN_SELECT = `
SELECT r.id, r.mode, r.label, r.created_at, r.window_start, r.window_end, r.status,
  (r.report_json IS NOT NULL AND r.report_json <> '') AS has_report,
  CASE WHEN json_valid(r.params_json) THEN json_extract(r.params_json, '$.earning.enabled') END AS earning_enabled,
  CASE WHEN json_valid(r.params_json) THEN json_extract(r.params_json, '$.earning.decider') END AS decider,
  CASE WHEN json_valid(r.params_json) THEN json_extract(r.params_json, '$.agent.risk.appetite') END AS appetite,
  (SELECT COUNT(*) FROM cycles c WHERE c.run_id = r.id) AS n_cycles,
  (SELECT COUNT(*) FROM cycles c WHERE c.run_id = r.id AND c.action = 'EXECUTE') AS n_executed,
  (SELECT COUNT(*) FROM grades g WHERE g.run_id = r.id) AS n_graded,
  (SELECT COUNT(*) FROM book_marks m WHERE m.run_id = r.id) AS n_marks,
  (SELECT MIN(ts) FROM cycles c WHERE c.run_id = r.id) AS first_ts,
  (SELECT MAX(ts) FROM cycles c WHERE c.run_id = r.id) AS last_ts,
  COALESCE((SELECT nav_usd FROM book_marks m WHERE m.run_id = r.id ORDER BY ts DESC LIMIT 1),
           (SELECT nav_usd FROM cycles c WHERE c.run_id = r.id ORDER BY seq DESC LIMIT 1)) AS last_nav,
  COALESCE((SELECT hold_nav_usd FROM book_marks m WHERE m.run_id = r.id ORDER BY ts DESC LIMIT 1),
           (SELECT hold_nav_usd FROM cycles c WHERE c.run_id = r.id ORDER BY seq DESC LIMIT 1)) AS last_hold,
  COALESCE((SELECT unmanaged_nav_usd FROM book_marks m WHERE m.run_id = r.id ORDER BY ts DESC LIMIT 1),
           (SELECT unmanaged_nav_usd FROM cycles c WHERE c.run_id = r.id ORDER BY seq DESC LIMIT 1)) AS last_unmanaged
FROM runs r`;

function modeLabels(mode: string | null, earning = false, decider: string | null = null): string[] {
  const out: string[] = [];
  if (mode === 'live') out.push(LABELS.shadow, LABELS.live);
  else if (mode && mode.startsWith('replay')) out.push(LABELS.replay);
  if (earning) out.push(EARN_LABEL);
  if (decider === 'engine' || decider === 'agent') out.push(`${AGENT_LABEL} (${decider === 'agent' ? 'LLM agent' : 'engine policy'})`);
  return out;
}

function runSummary(r: Row) {
  const nav = num(r.last_nav);
  const hold = num(r.last_hold);
  const unmanaged = num(r.last_unmanaged);
  const mode = str(r.mode);
  const earning = num(r.earning_enabled) === 1 || r.earning_enabled === true;
  const decider = str(r.decider) === 'engine' || str(r.decider) === 'agent' ? (str(r.decider) as 'engine' | 'agent') : null;
  return {
    id: str(r.id),
    mode,
    agentMode: earning ? ('earning' as const) : ('base' as const),
    earning,
    /** Agent-mode runs (earn-1.1.0): 'engine' | 'agent'; null otherwise. */
    decider,
    appetite: decider ? str(r.appetite) : null,
    labels: modeLabels(mode, earning, decider),
    label: str(r.label),
    status: str(r.status),
    createdAtMs: toMs(r.created_at),
    windowStartMs: toMs(r.window_start),
    windowEndMs: toMs(r.window_end),
    cycles: num(r.n_cycles) ?? 0,
    executed: num(r.n_executed) ?? 0,
    graded: num(r.n_graded) ?? 0,
    marks: num(r.n_marks) ?? 0,
    firstTs: num(r.first_ts),
    lastTs: num(r.last_ts),
    lastNavUsd: nav,
    lastHoldNavUsd: hold,
    lastUnmanagedNavUsd: unmanaged,
    lastVsHoldUsd: nav !== null && hold !== null ? nav - hold : null,
    lastVsUnmanagedUsd: nav !== null && unmanaged !== null ? nav - unmanaged : null,
    hasReport: bool(r.has_report) ?? false,
  };
}

function bookStartUsd(params: Row): number | null {
  return num(params.bookStartUsd) ?? num(obj(params.book).startUsd) ?? num(obj(params.book).bookStartUsd) ?? num(params.bookStart) ?? num(params.startUsd);
}

/** Numeric policy limits from the run's params (falls back to the code defaults). */
function limitsFor(params: Row): { source: 'run' | 'default'; limits: Record<string, number> } {
  const defaults = policyLimits(DEFAULT_POLICY);
  const p = obj(params.policy ?? params.policyConfig);
  const fromRun: Record<string, number> = {};
  for (const k of Object.keys(defaults)) {
    const v = num(p[k]);
    if (v !== null) fromRun[k] = v;
  }
  return Object.keys(fromRun).length ? { source: 'run', limits: { ...defaults, ...fromRun } } : { source: 'default', limits: defaults };
}

// ---------------------------------------------------------------------------------------------
// Evidence rows
// ---------------------------------------------------------------------------------------------

function receiptView(r: Row) {
  const topic = str(r.topic_id);
  const seq = num(r.sequence);
  const txId = str(r.tx_id);
  const parsed = parseJson(r.json);
  const rc = obj(parsed);
  return {
    id: str(r.id),
    createdAtMs: toMs(r.created_at),
    cycle: num(r.cycle),
    decisionId: str(r.decision_id),
    topicId: topic,
    sequence: seq,
    txId,
    status: str(r.status),
    decisionHash: str(r.decision_hash),
    chosen: str(rc.chosen),
    policy: str(rc.policy),
    model: str(rc.model),
    bookNavUsd: num(rc.bookNavUsd),
    txIds: strArr(rc.txIds, 20),
    receipt: isObj(parsed) ? parsed : null,
    links: {
      topic: entityUrl('topic', topic),
      /** HashScan page of the ConsensusSubmitMessage transaction (shows the message and its sequence). */
      message: txUrl(txId),
      /** Mirror-node REST record of this exact message (base64 body, consensus timestamp). */
      mirror: mirrorMessageUrl(topic, seq),
    },
  };
}

function actionView(r: Row) {
  const res = obj(parseJson(r.result_json));
  const txId = str(r.tx_id) ?? str(res.txId);
  const fee = num(r.fee_tinybar) ?? num(res.feeTinybar);
  return {
    id: str(r.id),
    createdAtMs: toMs(r.created_at),
    updatedAtMs: toMs(r.updated_at),
    decisionId: str(r.decision_id),
    kind: str(r.kind),
    venue: str(r.venue),
    status: str(r.status),
    resultStatus: str(res.status),
    txId,
    hashscan: safeUrl(res.hashscan) ?? txUrl(txId),
    gasUsed: num(r.gas_used) ?? num(res.gasUsed),
    feeTinybar: fee,
    feeHbar: fee !== null ? fee / 1e8 : null,
    error: str(r.error) ?? str(res.errorMessage),
    params: redact(parseJson(r.params_json)),
  };
}

function scheduleView(r: Row, nowMs: number) {
  const scheduleId = str(r.schedule_id);
  const expiresAtMs = toMs(r.expires_at);
  const valid = scheduleId !== null && ENTITY.test(scheduleId);
  return {
    id: str(r.id),
    scheduleId,
    scheduledTxId: str(r.scheduled_tx_id),
    amountHbar: num(r.amount_hbar),
    createdAtMs: toMs(r.created_at),
    expiresAtMs,
    expired: expiresAtMs !== null ? expiresAtMs < nowMs : null,
    status: str(r.status),
    reason: str(r.reason),
    hashscan: entityUrl('schedule', scheduleId),
    cosignHint: valid ? `npm run cosign -- ${scheduleId}` : 'npm run cosign -- --list',
  };
}

// ---------------------------------------------------------------------------------------------
// Control auth
// ---------------------------------------------------------------------------------------------

function safeEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

// ---------------------------------------------------------------------------------------------
// Static files
// ---------------------------------------------------------------------------------------------

const STATIC_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};
const STATIC_NAME = /^\/([A-Za-z0-9_-][A-Za-z0-9_.-]*)$/;
/** App paths: segments never start with '.', so no traversal and no dotfiles. */
const APP_PATH = /^\/((?:[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*)$/;

// ---------------------------------------------------------------------------------------------
// App
// ---------------------------------------------------------------------------------------------

export function createApp(db: DB, opts: AppOptions = {}): Hono {
  const app = new Hono();
  const now = opts.now ?? Date.now;
  const webRoot = resolve(opts.webRoot ?? resolve(ROOT, 'web'));
  const accountsFile = opts.accountsFile ?? resolve(ROOT, 'config', 'testnet.accounts.json');

  const safeEnv = (): Env | undefined => {
    try {
      return env();
    } catch {
      return undefined;
    }
  };
  const controlToken = (): string | undefined => {
    const t = 'controlToken' in opts ? opts.controlToken : safeEnv()?.CONTROL_TOKEN;
    return typeof t === 'string' && t.trim() !== '' ? t.trim() : undefined;
  };
  const llmBudget = (): number | null => ('llmDailyBudgetUsd' in opts ? (opts.llmDailyBudgetUsd ?? null) : (safeEnv()?.LLM_DAILY_BUDGET_USD ?? null));

  let accountsCache: { value: unknown } | undefined;
  const accounts = (): unknown => {
    if (!accountsCache) {
      let value: unknown = null;
      try {
        if (existsSync(accountsFile)) value = JSON.parse(readFileSync(accountsFile, 'utf8')) as unknown;
      } catch {
        value = null;
      }
      accountsCache = { value: redact(value) };
    }
    return accountsCache.value;
  };

  // ---- queries ----
  const runById = (id: string): Row | undefined => db.prepare('SELECT * FROM runs WHERE id = ?').get(id) as Row | undefined;
  const latestLiveRun = (): Row | undefined =>
    // a dry-run row (killed before its cleanup) never outranks a real live run
    db.prepare(`SELECT * FROM runs WHERE mode = 'live' ORDER BY CASE WHEN id LIKE 'dryrun-%' THEN 1 ELSE 0 END, CASE WHEN status = 'running' THEN 0 ELSE 1 END, created_at DESC LIMIT 1`).get() as Row | undefined;
  /** `run` query param: an id, 'live' / absent = latest live run, 'all' = no filter. */
  const resolveRun = (param: string | undefined): { all: true } | { all: false; run: Row | undefined; requested: string | null } => {
    if (param === 'all') return { all: true };
    if (param === undefined || param === '' || param === 'live') return { all: false, run: latestLiveRun(), requested: null };
    return { all: false, run: runById(param), requested: param };
  };

  app.use('/api/*', cors({ origin: '*', allowMethods: ['GET', 'HEAD', 'OPTIONS'] }));
  app.use('*', async (c, next) => {
    await next();
    c.header('X-Content-Type-Options', 'nosniff');
  });

  app.notFound((c) => (c.req.path.startsWith('/api/') ? c.json({ error: 'not found', path: c.req.path }, 404) : c.text('Not found', 404)));

  app.onError((err, c) => {
    console.error('[api]', err);
    return c.json({ error: 'internal error', detail: err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200) }, 500);
  });

  // ---- health ----
  app.get('/api/health', (c) => {
    const v = db.prepare('SELECT version FROM schema_version').get() as Row | undefined;
    return c.json({ ok: true, time: new Date(now()).toISOString(), schemaVersion: num(v?.version), labels: LABELS });
  });

  // ---- state ----
  app.get('/api/state', (c) => {
    const nowMs = now();
    const runParam = c.req.query('run');
    const run = runParam && runParam !== 'live' ? runById(runParam) : latestLiveRun();
    const runId = run ? str(run.id) : null;
    const params = obj(redact(parseJson(run?.params_json)));
    const latest = runId ? (db.prepare('SELECT * FROM cycles WHERE run_id = ? ORDER BY seq DESC LIMIT 1').get(runId) as Row | undefined) : undefined;
    const latestSummary = latest ? (db.prepare(`${CYCLE_SUMMARY_SELECT} WHERE c.id = ?`).get(latest.id) as Row | undefined) : undefined;
    const mark = runId ? (db.prepare('SELECT * FROM book_marks WHERE run_id = ? ORDER BY ts DESC LIMIT 1').get(runId) as Row | undefined) : undefined;
    const firstMark = runId ? (db.prepare('SELECT nav_usd FROM book_marks WHERE run_id = ? ORDER BY ts ASC LIMIT 1').get(runId) as Row | undefined) : undefined;

    // NAV: the most recent of (latest mark, latest cycle).
    const markTs = num(mark?.ts);
    const cycleTs = num(latest?.ts);
    const navSrc = mark && (cycleTs === null || (markTs !== null && markTs >= cycleTs)) ? mark : latest;
    const startUsd = bookStartUsd(params) ?? num(firstMark?.nav_usd);
    let nav = null;
    if (navSrc) {
      const n = num(navSrc.nav_usd);
      const h = num(navSrc.hold_nav_usd);
      const u = num(navSrc.unmanaged_nav_usd);
      nav = {
        label: LABELS.shadow,
        asOf: num(navSrc.ts),
        source: navSrc === mark ? 'mark' : 'cycle',
        priceUsd: num(navSrc.s),
        navUsd: n,
        holdNavUsd: h,
        unmanagedNavUsd: u,
        startUsd,
        changeUsd: n !== null && startUsd !== null ? n - startUsd : null,
        vsHoldUsd: n !== null && h !== null ? n - h : null,
        vsUnmanagedUsd: n !== null && u !== null ? n - u : null,
        vsHoldPct: n !== null && h ? (n - h) / h : null,
        vsUnmanagedPct: n !== null && u ? (n - u) / u : null,
        feesUsd: num(mark?.fees_usd),
        costsUsd: num(mark?.costs_usd),
      };
    }

    // Position: latest mark state, else the latest cycle's snapshot book.
    const markState = parseJson(mark?.state_json);
    const S = num(navSrc?.s) ?? num(latest?.s);
    const agentMode = agentModeOf(params);
    const earning = runId && agentMode === 'earning' ? earnStateView(db, runId, params, nowMs) : null;
    const agentP = agentParamsOf(params);
    const agent = runId && agentP ? agentStateView(db, runId, params) : null;
    // (an earning mark state is a PortfolioLedgerState, not a BookState: never read it as a base book)
    const position = !earning
      ? (positionView(markState, S, mark?.in_range) ?? positionView(parseJson(latest?.snapshot_json), num(latest?.s), null))
      : {
            kind: 'EARNING_POT',
            description: earning.pools.length ? earning.pools.map((p) => `${p.pool} ${p.kind === 'V2' ? 'range' : 'full range'} $${Math.round(p.valueUsd)}${p.inRange ? '' : ' (out of range)'}`).join(' · ') : 'All idle',
            inRange: earning.pools.filter((p) => p.kind === 'V2').every((p) => p.inRange),
            priceUsd: S,
          valueUsd: earning.navUsd,
          costsUsd: earning.attribution.costsUsd,
        };

    const evaluation = obj(parseJson(latest?.evaluation_json));
    const chosen = str(latest?.chosen);
    const decision = decisionView(parseJson(latest?.decision_json), false);
    const policyRaw = parseJson(latest?.policy_json) ?? (typeof latest?.policy_json === 'string' && /^(PASS|REJECT)/.test(latest.policy_json) ? latest.policy_json : null);

    const agg = runId
      ? (db
          .prepare(
            `SELECT COUNT(*) AS n, COALESCE(SUM(action = 'EXECUTE'), 0) AS executed, COALESCE(SUM(triggered), 0) AS triggered,
               COALESCE(SUM(CASE WHEN ${jx('decision_json', '$.source')} = 'llm' THEN 1 ELSE 0 END), 0) AS llm,
               COALESCE(SUM(CASE WHEN ${jx('decision_json', '$.source')} = 'fallback-hold' THEN 1 ELSE 0 END), 0) AS fallback,
               MIN(ts) AS first_ts, MAX(ts) AS last_ts
             FROM cycles WHERE run_id = ?`,
          )
          .get(runId) as Row)
      : undefined;
    const inRangeAgg = runId ? (db.prepare('SELECT AVG(in_range) AS share, COUNT(in_range) AS n FROM book_marks WHERE run_id = ?').get(runId) as Row) : undefined;
    const lastExec = runId
      ? (db.prepare(`SELECT id, seq, ts, chosen FROM cycles WHERE run_id = ? AND action = 'EXECUTE' ORDER BY seq DESC LIMIT 1`).get(runId) as Row | undefined)
      : undefined;

    const day = utcDay(nowMs);
    const llm = db
      .prepare(
        `SELECT COUNT(*) AS calls, COALESCE(SUM(status = 'denied'), 0) AS denied,
           COALESCE(SUM(CASE WHEN status = 'reserved' THEN reserved_usd ELSE COALESCE(actual_usd, reserved_usd) END), 0) AS committed,
           COALESCE(SUM(COALESCE(actual_usd, 0)), 0) AS settled
         FROM llm_calls WHERE day = ?`,
      )
      .get(day) as Row;
    const lastLlm = db.prepare(`SELECT provider, model, created_at, status FROM llm_calls WHERE status <> 'denied' ORDER BY created_at DESC LIMIT 1`).get() as Row | undefined;
    const pending = (db.prepare(`SELECT * FROM schedules WHERE status = 'pending' ORDER BY created_at DESC`).all() as Row[]).map((r) => scheduleView(r, nowMs));

    return c.json({
      labels: LABELS,
      nowMs,
      mode: agentMode,
      decider: agentP?.decider ?? null,
      appetite: agentP?.appetite ?? null,
      paused: getState(db, 'paused') === '1',
      accounts: accounts(),
      run: run
        ? {
            id: runId,
            mode: str(run.mode),
            agentMode,
            label: str(run.label),
            status: str(run.status),
            createdAtMs: toMs(run.created_at),
            bookStartUsd: startUsd,
            model: str(params.model) ?? str(obj(params.llm).model),
            provider: str(params.provider) ?? str(obj(params.llm).provider),
            engineVersion: str(params.engineVersion) ?? str(obj(params.engine).version),
            decider: agentP?.decider ?? null,
            appetite: agentP?.appetite ?? null,
            labels: modeLabels(str(run.mode), agentMode === 'earning', agentP?.decider ?? null),
          }
        : null,
      stats: agg
        ? {
            cycles: num(agg.n) ?? 0,
            executed: num(agg.executed) ?? 0,
            holds: (num(agg.n) ?? 0) - (num(agg.executed) ?? 0),
            triggered: num(agg.triggered) ?? 0,
            llmDecisions: num(agg.llm) ?? 0,
            fallbackHolds: num(agg.fallback) ?? 0,
            firstTs: num(agg.first_ts),
            lastTs: num(agg.last_ts),
            inRangeShare: num(inRangeAgg?.share),
            inRangeSamples: num(inRangeAgg?.n) ?? 0,
            lastExecuted: lastExec ? { id: str(lastExec.id), seq: num(lastExec.seq), ts: num(lastExec.ts), chosen: str(lastExec.chosen) } : null,
          }
        : null,
      nav,
      position,
      latestCycle: latestSummary ? cycleSummary(latestSummary) : null,
      decision: decision ? { cycleId: str(latest?.id), seq: num(latest?.seq), ts: num(latest?.ts), ...decision } : null,
      engine: latest ? evaluationMeta(evaluation) : null,
      candidates: latest ? candidateRows(evaluation, chosen) : [],
      policy: policyView(policyRaw),
      policyLimits: limitsFor(params),
      rail: railView(parseJson(latest?.rail_json)),
      ...(earning ? { earning } : {}),
      ...(agent ? { agent } : {}),
      pendingSchedules: pending,
      // the run's own setting (worker flag / UI config) wins over the API process env
      ownerSigning: str(obj(obj(params).agent).ownerSigning) ?? safeEnv()?.OWNER_SIGNING ?? 'manual',
      llm: {
        day,
        spentTodayUsd: num(llm.committed) ?? 0,
        settledTodayUsd: num(llm.settled) ?? 0,
        callsToday: (num(llm.calls) ?? 0) - (num(llm.denied) ?? 0),
        deniedToday: num(llm.denied) ?? 0,
        dailyBudgetUsd: llmBudget(),
        lastProvider: str(lastLlm?.provider),
        lastModel: str(lastLlm?.model),
        lastCallAtMs: toMs(lastLlm?.created_at),
      },
    });
  });

  // ---- runs ----
  const listRuns = (where = '', ...args: unknown[]) => (db.prepare(`${RUN_SELECT} ${where} ORDER BY r.created_at DESC`).all(...args) as Row[]).map(runSummary);

  app.get('/api/runs', (c) => c.json({ runs: listRuns() }));

  app.get('/api/replay', (c) => {
    const rows = db.prepare(`${RUN_SELECT} WHERE r.mode LIKE 'replay%' ORDER BY r.created_at DESC`).all() as Row[];
    const reports = new Map((db.prepare(`SELECT id, report_json FROM runs WHERE mode LIKE 'replay%'`).all() as Row[]).map((r) => [str(r.id), redact(parseJson(r.report_json))]));
    return c.json({ label: LABELS.replay, runs: rows.map((r) => ({ ...runSummary(r), report: reports.get(str(r.id)) ?? null })) });
  });

  app.get('/api/runs/:id', (c) => {
    const id = c.req.param('id');
    const row = db.prepare(`${RUN_SELECT} WHERE r.id = ?`).get(id) as Row | undefined;
    if (!row) return c.json({ error: 'run not found', id }, 404);
    const full = runById(id) ?? {};
    const params = obj(redact(parseJson(full.params_json)));
    const marks = db.prepare('SELECT COUNT(*) AS n, MIN(ts) AS first_ts, MAX(ts) AS last_ts, AVG(in_range) AS in_range FROM book_marks WHERE run_id = ?').get(id) as Row;
    const first = db.prepare('SELECT ts, nav_usd, hold_nav_usd, unmanaged_nav_usd FROM cycles WHERE run_id = ? ORDER BY seq ASC LIMIT 1').get(id) as Row | undefined;
    return c.json({
      run: {
        ...runSummary(row),
        params,
        report: redact(parseJson(full.report_json)),
        bookStartUsd: bookStartUsd(params) ?? num(first?.nav_usd),
        firstCycle: first ? { ts: num(first.ts), navUsd: num(first.nav_usd), holdNavUsd: num(first.hold_nav_usd), unmanagedNavUsd: num(first.unmanaged_nav_usd) } : null,
        marksSummary: { n: num(marks.n) ?? 0, firstTs: num(marks.first_ts), lastTs: num(marks.last_ts), inRangeShare: num(marks.in_range) },
        policyLimits: limitsFor(params),
      },
    });
  });

  // ---- cycles ----
  const listCycles = (c: Context) => {
    const sel = resolveRun(c.req.query('run'));
    const limit = intParam(c.req.query('limit'), 50, 1, 1000);
    const offset = intParam(c.req.query('offset'), 0, 0, 10_000_000);
    const where: string[] = [];
    const args: unknown[] = [];
    let runId: string | null = null;
    if (!sel.all) {
      if (!sel.run) return c.json({ runId: sel.requested, total: 0, limit, offset, items: [] });
      runId = str(sel.run.id);
      where.push('c.run_id = ?');
      args.push(runId);
    }
    if (truthyParam(c.req.query('executed'))) where.push(`c.action = 'EXECUTE'`);
    if (truthyParam(c.req.query('triggered'))) where.push('c.triggered = 1');
    const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = num((db.prepare(`SELECT COUNT(*) AS n FROM cycles c ${w}`).get(...args) as Row).n) ?? 0;
    const order = c.req.query('order') === 'asc' ? 'ASC' : 'DESC';
    const rows = db.prepare(`${CYCLE_SUMMARY_SELECT} ${w} ORDER BY c.ts ${order}, c.seq ${order} LIMIT ? OFFSET ?`).all(...args, limit, offset) as Row[];
    return c.json({ runId: sel.all ? 'all' : runId, total, limit, offset, items: rows.map(cycleSummary) });
  };
  app.get('/api/cycles', listCycles);
  app.get('/api/decisions', listCycles);

  const cycleDetail = (c: Context) => {
    const id = c.req.param('id') ?? '';
    const r = db.prepare('SELECT * FROM cycles WHERE id = ?').get(id) as Row | undefined;
    if (!r) return c.json({ error: 'cycle not found', id }, 404);
    const summary = db.prepare(`${CYCLE_SUMMARY_SELECT} WHERE c.id = ?`).get(id) as Row;
    const run = runById(str(r.run_id) ?? '');
    const evaluation = obj(parseJson(r.evaluation_json));
    const chosen = str(r.chosen);
    const rows = candidateRows(evaluation, chosen);
    const meta = evaluationMeta(evaluation);
    const g = db.prepare('SELECT * FROM grades WHERE cycle_id = ?').get(id) as Row | undefined;
    const grade = gradeView(g);
    const gradeJson = parseJson(g?.json);

    // Counterfactual table: forecast at decision time vs realized on the same path.
    let counterfactual: unknown[] = [];
    let forecast = null;
    if (grade) {
      const known = new Set(rows.map((x) => x.id));
      const realized = realizedMap(gradeJson, known);
      // The documented grade columns are authoritative over the free-form per-candidate json.
      if (meta.holdId && grade.holdRealizedUsd !== null) realized.set(meta.holdId, grade.holdRealizedUsd);
      if (grade.bestHindsightId && grade.bestHindsightUsd !== null) realized.set(grade.bestHindsightId, grade.bestHindsightUsd);
      if (grade.chosen && grade.chosenRealizedUsd !== null) realized.set(grade.chosen, grade.chosenRealizedUsd);
      const cf = rows.map((x) => {
        const re = realized.get(x.id) ?? null;
        return {
          id: x.id,
          kind: x.kind,
          feasible: x.feasible,
          score: x.score,
          forecastMeanUsd: x.meanRelPnlUsd,
          p05: x.p05,
          p50: x.p50,
          p95: x.p95,
          pExit: x.pExit,
          realizedUsd: re,
          errorUsd: re !== null && x.meanRelPnlUsd !== null ? re - x.meanRelPnlUsd : null,
          inBand: re !== null && x.p05 !== null && x.p95 !== null ? re >= x.p05 && re <= x.p95 : null,
          isChosen: x.isChosen,
          isHold: x.isHold,
          isBest: x.isBest,
          isHindsightBest: x.id === grade.bestHindsightId,
        };
      });
      for (const [id2, re] of realized) {
        if (known.has(id2)) continue;
        cf.push({ id: id2, kind: null, feasible: null, score: null, forecastMeanUsd: null, p05: null, p50: null, p95: null, pExit: null, realizedUsd: re, errorUsd: null, inBand: null, isChosen: id2 === chosen, isHold: id2 === meta.holdId, isBest: false, isHindsightBest: id2 === grade.bestHindsightId });
      }
      counterfactual = cf;
      const ch = rows.find((x) => x.id === (grade.chosen ?? chosen));
      forecast = {
        candidateId: grade.chosen ?? chosen,
        meanUsd: ch?.meanRelPnlUsd ?? null,
        p05: ch?.p05 ?? null,
        p50: ch?.p50 ?? null,
        p95: ch?.p95 ?? null,
        pExit: grade.forecastPExit ?? ch?.pExit ?? null,
        realizedUsd: grade.chosenRealizedUsd,
        percentile: grade.forecastPercentile,
        withinBand: grade.withinBand,
        exitedRange: grade.exitedRange,
      };
    }

    const receiptSeq = num(r.receipt_seq);
    const receipts = (db.prepare('SELECT * FROM receipts WHERE decision_id = ? OR (? IS NOT NULL AND sequence = ?) ORDER BY created_at').all(id, receiptSeq, receiptSeq) as Row[]).map(receiptView);
    const actions = (db.prepare('SELECT * FROM actions WHERE decision_id = ? ORDER BY created_at').all(id) as Row[]).map(actionView);

    return c.json({
      cycle: cycleSummary(summary),
      run: run
        ? {
            id: str(run.id),
            mode: str(run.mode),
            agentMode: agentModeOf(parseJson(run.params_json)),
            decider: agentParamsOf(parseJson(run.params_json))?.decider ?? null,
            label: str(run.label),
            labels: modeLabels(str(run.mode), paramsEarning(parseJson(run.params_json)), agentParamsOf(parseJson(run.params_json))?.decider ?? null),
          }
        : null,
      snapshot: parseJson(r.snapshot_json),
      engine: meta,
      candidates: rows,
      decision: decisionView(parseJson(r.decision_json), true),
      policy: policyView(parseJson(r.policy_json) ?? (typeof r.policy_json === 'string' && /^(PASS|REJECT)/.test(r.policy_json) ? r.policy_json : null)),
      rail: railView(parseJson(r.rail_json)),
      grade: grade ? { ...grade, json: gradeJson } : null,
      forecast,
      counterfactual,
      receipts,
      actions,
      ...(str(evaluation.engineVersion) === 'earn-1.0.0' ? { earning: earnCycleView(evaluation, parseJson(r.decision_json), chosen) } : {}),
      ...(obj(parseJson(r.decision_json)).mode === 'agent' && obj(parseJson(r.decision_json)).kind === 'session' ? { agentSession: sessionView(db, r) } : {}),
    });
  };
  app.get('/api/cycles/:id', cycleDetail);
  app.get('/api/decisions/:id', cycleDetail);

  // ---- agent sessions (agent-mode runs) ----
  app.get('/api/sessions', (c) => {
    const sel = resolveRun(c.req.query('run'));
    if (sel.all) return c.json({ error: 'sessions need a single run' }, 400);
    if (!sel.run) return c.json({ runId: sel.requested, decider: null, items: [] });
    const runId = str(sel.run.id) ?? '';
    const ap = agentParamsOf(parseJson(sel.run.params_json));
    const limit = intParam(c.req.query('limit'), 50, 1, 500);
    return c.json({ runId, decider: ap?.decider ?? null, appetite: ap?.appetite ?? null, items: ap ? sessionList(db, runId, limit) : [] });
  });

  app.get('/api/sessions/:id', (c) => {
    const id = c.req.param('id');
    const s = sessionDetail(db, id);
    if (!s) return c.json({ error: 'session not found', id }, 404);
    return c.json({ session: s });
  });

  app.get('/api/decisions/:id/snapshot', (c) => {
    const id = c.req.param('id');
    const r = db.prepare('SELECT id, snapshot_hash, snapshot_json FROM cycles WHERE id = ?').get(id) as Row | undefined;
    if (!r) return c.json({ error: 'cycle not found', id }, 404);
    return c.json({ cycleId: str(r.id), snapshotHash: str(r.snapshot_hash), snapshot: parseJson(r.snapshot_json), snapshotJson: str(r.snapshot_json) });
  });

  // ---- marks (chart series, downsampled) ----
  app.get('/api/marks', (c) => {
    const sel = resolveRun(c.req.query('run'));
    if (sel.all) return c.json({ error: 'marks need a single run' }, 400);
    if (!sel.run) return c.json({ runId: sel.requested, mode: null, labels: [], total: 0, step: 1, points: [], events: [], summary: null });
    const runId = str(sel.run.id) ?? '';
    const target = intParam(c.req.query('limit'), MAX_MARK_POINTS, 2, MAX_MARK_POINTS);
    const agg = db
      .prepare('SELECT COUNT(*) AS n, MIN(ts) AS first_ts, MAX(ts) AS last_ts, AVG(in_range) AS in_range, MAX(fees_usd) AS fees, MAX(costs_usd) AS costs FROM book_marks WHERE run_id = ?')
      .get(runId) as Row;
    const total = num(agg.n) ?? 0;
    const earningRun = paramsEarning(parseJson(sel.run.params_json));
    // Stride sampling that always keeps the first and the last point: ≤ target points.
    const step = total <= target ? 1 : Math.ceil((total - 1) / (target - 1));
    const ex = (path: string, as: string) => `CASE WHEN json_valid(state_json) THEN json_extract(state_json, '${path}') END AS ${as}`;
    const earnCols = earningRun
      ? `, ${ex('$.mark.R', 'e_r')}, ${ex('$.mark.incentivesUsd', 'e_inc')}, ${ex('$.mark.stakingUsd', 'e_stk')}, ${ex('$.mark.mandate.usdShare', 'e_usd')}, ${ex('$.mark.mandate.sauceShare', 'e_sauce')}, ${ex('$.mark.mandate.ok', 'e_mok')}`
      : '';
    const rows = db
      .prepare(
        `WITH m AS (
           SELECT ts, s, nav_usd, hold_nav_usd, unmanaged_nav_usd, fees_usd, costs_usd, in_range${earnCols}, ROW_NUMBER() OVER (ORDER BY ts) AS rn
           FROM book_marks WHERE run_id = ?)
         SELECT ts, s, nav_usd, hold_nav_usd, unmanaged_nav_usd, fees_usd, costs_usd, in_range${earningRun ? ', e_r, e_inc, e_stk, e_usd, e_sauce, e_mok' : ''} FROM m
         WHERE ((rn - 1) % ?) = 0 OR rn = ? ORDER BY ts`,
      )
      .all(runId, step, total) as Row[];
    const events = (db.prepare(`SELECT id, seq, ts, chosen FROM cycles WHERE run_id = ? AND action = 'EXECUTE' ORDER BY ts LIMIT 1000`).all(runId) as Row[]).map((e) => ({
      cycleId: str(e.id),
      seq: num(e.seq),
      ts: num(e.ts),
      chosen: str(e.chosen),
    }));
    const mode = str(sel.run.mode);
    return c.json({
      runId,
      mode,
      ...(earningRun ? { agentMode: 'earning' } : {}),
      labels: modeLabels(mode, earningRun),
      total,
      step,
      points: rows.map((r) => ({
        ts: num(r.ts),
        s: num(r.s),
        navUsd: num(r.nav_usd),
        holdNavUsd: num(r.hold_nav_usd),
        unmanagedNavUsd: num(r.unmanaged_nav_usd),
        feesUsd: num(r.fees_usd),
        costsUsd: num(r.costs_usd),
        inRange: bool(r.in_range),
        ...(earningRun
          ? { r: num(r.e_r), incentivesUsd: num(r.e_inc), stakingUsd: num(r.e_stk), usdShare: num(r.e_usd), sauceShare: num(r.e_sauce), mandateOk: bool(r.e_mok) }
          : {}),
      })),
      events,
      summary: total ? { firstTs: num(agg.first_ts), lastTs: num(agg.last_ts), inRangeShare: num(agg.in_range), maxFeesUsd: num(agg.fees), maxCostsUsd: num(agg.costs) } : null,
    });
  });

  // ---- grades + calibration ----
  app.get('/api/grades', (c) => {
    const param = c.req.query('run');
    const limit = intParam(c.req.query('limit'), 200, 1, 5000);
    let runId: string | null = null;
    if (param && param !== 'all') {
      const run = param === 'live' ? latestLiveRun() : runById(param);
      if (!run) return c.json({ runId: param, total: 0, calibration: calibration([]), items: [] });
      runId = str(run.id);
    }
    const all = (
      runId
        ? db.prepare('SELECT g.*, c.seq AS c_seq, c.ts AS c_ts, c.action AS c_action FROM grades g LEFT JOIN cycles c ON c.id = g.cycle_id WHERE g.run_id = ? ORDER BY c.ts DESC, g.graded_at DESC').all(runId)
        : db.prepare('SELECT g.*, c.seq AS c_seq, c.ts AS c_ts, c.action AS c_action FROM grades g LEFT JOIN cycles c ON c.id = g.cycle_id ORDER BY c.ts DESC, g.graded_at DESC').all()
    ) as Row[];
    return c.json({
      runId: runId ?? 'all',
      total: all.length,
      calibration: calibration(all),
      items: all.slice(0, limit).map((g) => ({ ...gradeView(g), cycle: { seq: num(g.c_seq), ts: num(g.c_ts), action: str(g.c_action) } })),
    });
  });

  // ---- evidence ----
  app.get('/api/receipts', (c) => {
    const limit = intParam(c.req.query('limit'), 50, 1, 500);
    const rows = db.prepare('SELECT * FROM receipts ORDER BY COALESCE(created_at, 0) DESC, COALESCE(sequence, 0) DESC LIMIT ?').all(limit) as Row[];
    const total = num((db.prepare('SELECT COUNT(*) AS n FROM receipts').get() as Row).n) ?? 0;
    const acc = obj(accounts());
    const topicId = str(obj(acc.hcsTopic).id);
    return c.json({ total, topic: topicId ? { id: topicId, hashscan: entityUrl('topic', topicId) } : null, items: rows.map(receiptView) });
  });

  app.get('/api/actions', (c) => {
    const limit = intParam(c.req.query('limit'), 50, 1, 500);
    const rows = db
      .prepare('SELECT id, created_at, updated_at, decision_id, kind, venue, params_json, tx_id, status, result_json, error, gas_used, fee_tinybar FROM actions ORDER BY created_at DESC LIMIT ?')
      .all(limit) as Row[];
    const agg = db.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(fee_tinybar), 0) AS fees, COALESCE(SUM(status = 'confirmed'), 0) AS confirmed FROM actions`).get() as Row;
    return c.json({
      label: LABELS.live,
      total: num(agg.n) ?? 0,
      confirmed: num(agg.confirmed) ?? 0,
      totalFeeHbar: (num(agg.fees) ?? 0) / 1e8,
      items: rows.map(actionView),
    });
  });

  // ---- control (authenticated; the only writes) ----
  const control = (paused: boolean) => (c: Context) => {
    const expected = controlToken();
    if (!expected) return c.json({ error: 'control API disabled: CONTROL_TOKEN is not set' }, 403);
    const m = /^Bearer\s+(\S+)\s*$/i.exec(c.req.header('authorization') ?? '');
    if (!m || !safeEqual(m[1] ?? '', expected)) {
      c.header('WWW-Authenticate', 'Bearer');
      return c.json({ error: 'unauthorized' }, 401);
    }
    setState(db, 'paused', paused ? '1' : '0');
    return c.json({ ok: true, paused: getState(db, 'paused') === '1' });
  };
  app.post('/api/control/pause', control(true));
  app.post('/api/control/resume', control(false));

  // ---- owner-managed agent configuration (GET public; PUT with the control token) ----
  const configContext = (): ConfigContext => {
    if (opts.agentConfigContext) return opts.agentConfigContext();
    const e = safeEnv();
    const defaults = { ...CONFIG_DEFAULTS_FALLBACK, mandate: { ...CONFIG_DEFAULTS_FALLBACK.mandate } };
    try {
      const fz = JSON.parse(readFileSync(resolve(ROOT, 'config', 'frozen-agent-params.json'), 'utf8')) as { appetite?: AgentConfig['appetite']; mandate?: AgentConfig['mandate']; maxSessionsPerDay?: number };
      if (fz.appetite) defaults.appetite = fz.appetite;
      if (fz.mandate) defaults.mandate = { ...fz.mandate };
      if (typeof fz.maxSessionsPerDay === 'number') defaults.maxSessionsPerDay = fz.maxSessionsPerDay;
    } catch {
      /* code defaults */
    }
    const os = (e?.OWNER_SIGNING ?? 'manual').trim().toLowerCase();
    if (os === 'auto' && e?.HEDERA_NETWORK === 'testnet') defaults.ownerSigning = 'auto';
    return { network: e?.HEDERA_NETWORK ?? 'testnet', profiles: profileNames(process.env), defaults };
  };
  const configView = (ctx: ConfigContext) => {
    const stored = readStoredAgentConfig(db);
    const applied = appliedAgentConfig(db);
    return {
      config: effectiveAgentConfig(db, ctx.defaults),
      limits: configLimits(ctx),
      version: stored.version,
      updatedAt: stored.updatedAt,
      updatedBy: stored.updatedBy,
      appliesAt: 'pause: next cycle; everything else: next worker start (explicit worker flags win)',
      workerAppliedVersion: applied?.version ?? null,
      workerStartedAt: applied?.at ?? null,
      restartPending: applied ? applied.version !== stored.version : stored.version > 0,
      network: ctx.network,
      history: stored.history.slice(-10).reverse(),
    };
  };
  app.get('/api/agent-config', (c) => c.json(configView(configContext())));
  app.put('/api/agent-config', async (c) => {
    const expected = controlToken();
    if (!expected) return c.json({ error: 'config API disabled: CONTROL_TOKEN is not set' }, 403);
    const m = /^Bearer\s+(\S+)\s*$/i.exec(c.req.header('authorization') ?? '');
    if (!m || !safeEqual(m[1] ?? '', expected)) {
      c.header('WWW-Authenticate', 'Bearer');
      return c.json({ error: 'unauthorized' }, 401);
    }
    let body: { config?: unknown; expectedVersion?: unknown };
    try {
      body = (await c.req.json()) as typeof body;
    } catch {
      return c.json({ error: 'body must be JSON: {config, expectedVersion}' }, 400);
    }
    const ctx = configContext();
    const current = effectiveAgentConfig(db, ctx.defaults);
    const violations = validateAgentConfigPatch(body.config, current, ctx);
    if (violations.length) return c.json({ error: 'invalid configuration', violations }, 400);
    if (typeof body.expectedVersion !== 'number' || !Number.isInteger(body.expectedVersion)) return c.json({ error: 'expectedVersion (integer) is required', violations: [{ field: 'expectedVersion', message: 'required' }] }, 400);
    try {
      const r = writeAgentConfig(db, body.config as Parameters<typeof writeAgentConfig>[1], body.expectedVersion, 'owner (control token)', ctx);
      return c.json({ ok: true, config: r.config, version: r.version, view: configView(ctx) });
    } catch (e) {
      if (e instanceof ConfigVersionConflict) return c.json({ error: e.message }, 409);
      throw e;
    }
  });

  // ---- static files: the web app (app/) at /, the classic dashboard (web/) at /classic ----
  const appRoot = resolve(opts.appRoot ?? resolve(ROOT, 'app'));
  const sendFile = async (c: Context, root: string, rel: string): Promise<Response | null> => {
    const file = resolve(root, rel);
    const type = STATIC_TYPES[extname(file).toLowerCase()];
    if (!type || !file.startsWith(root + sep)) return null;
    try {
      const buf = await readFile(file);
      return c.body(new Uint8Array(buf), 200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
    } catch {
      return null;
    }
  };
  const notFound = (c: Context): Response => c.text('Not found', 404);
  app.get('/', async (c) => (await sendFile(c, appRoot, 'index.html')) ?? (await sendFile(c, webRoot, 'index.html')) ?? notFound(c));
  app.get('/classic', async (c) => (await sendFile(c, webRoot, 'index.html')) ?? notFound(c));
  app.get('/showcase', (c) => c.redirect('/'));
  app.get('/showcase/*', (c) => c.redirect('/'));
  app.get('*', async (c): Promise<Response> => {
    if (c.req.path.startsWith('/api/')) return c.json({ error: 'not found', path: c.req.path }, 404);
    const m = APP_PATH.exec(c.req.path);
    if (!m?.[1]) return notFound(c);
    const fromApp = await sendFile(c, appRoot, m[1]);
    if (fromApp) return fromApp;
    // classic dashboard assets (/app.js, /styles.css): single-segment names only
    return (STATIC_NAME.test(c.req.path) ? await sendFile(c, webRoot, m[1]) : null) ?? notFound(c);
  });

  return app;
}
