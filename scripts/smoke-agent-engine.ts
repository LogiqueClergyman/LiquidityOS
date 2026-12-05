/**
 * Real-data smoke of AGENT MODE with decider 'engine' (earn-1.1.0 engine policy, real simulator, no LLM):
 * 3 days in TUNE from 2026-10-14 (data floor 2026-09-05, AGENT_SOURCE_SERIES), run id 'smoke-agent-engine'.
 * History is read through a READ-ONLY connection to data/liquidityos.db (shared with the live worker, schema 6); the
 * run's rows go to a scratch DB (migrated to 7) in the OS temp dir, deleted at the end (also on failure).
 *
 *   npx tsx scripts/smoke-agent-engine.ts [--days 3] [--grade7]
 */
import Database from 'better-sqlite3';
import { StubProvider } from '../src/agent/llm/stub.ts';
import { AGENT_SOURCE_SERIES } from '../src/agentic/snapshot.ts';
import { AgentLoop, type CycleSummary } from '../src/core/loop.ts';
import { DEFAULT_EARN_PARAMS } from '../src/earn/evaluate.ts';
import { createEarnPolicyEngine, type EarnPolicyEngine } from '../src/earn/policy/index.ts';
import { HistoricalPortfolioSource } from '../src/earn/source.ts';
import { DEFAULT_PARAMS } from '../src/engine/evaluate.ts';
import { DEFAULT_POLICY } from '../src/policy/config.ts';
import { DEV_MIN_DATA_TS } from '../src/replay/windows.ts';
import { migrate, type DB } from '../src/store/db.ts';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const RUN = 'smoke-agent-engine';
const DATA_DISCIPLINE_TS = 1_788_566_400;
const START = Date.parse('2026-10-14T00:00:00Z') / 1000;

function cleanup(db: DB): void {
  db.transaction(() => {
    db.prepare(`DELETE FROM session_steps WHERE session_id IN (SELECT id FROM llm_sessions WHERE run_id = ?)`).run(RUN);
    for (const t of ['llm_sessions', 'memory_events', 'mem_episodes', 'mem_notes', 'mem_rules', 'grades', 'book_marks', 'cycles']) db.prepare(`DELETE FROM ${t} WHERE run_id = ?`).run(RUN);
    db.prepare('DELETE FROM runs WHERE id = ?').run(RUN);
  })();
}

function remaining(db: DB): number {
  let n = 0;
  for (const t of ['llm_sessions', 'memory_events', 'mem_episodes', 'mem_notes', 'mem_rules', 'grades', 'book_marks', 'cycles']) n += (db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE run_id = ?`).get(RUN) as { n: number }).n;
  return n + (db.prepare('SELECT COUNT(*) AS n FROM runs WHERE id = ?').get(RUN) as { n: number }).n;
}

const pct = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? (s[Math.min(s.length - 1, Math.floor(p * s.length))] as number) : Number.NaN;
};
const f2 = (x: number) => x.toFixed(2);
/** --mem: print memory every 2 hourly cycles and abort above this RSS (protects the machine while diagnosing leaks). */
const MEM_ABORT_BYTES = 6 * 2 ** 30;

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const days = Number(args[args.indexOf('--days') + 1] ?? 3) || 3;
  const grade7 = args.includes('--grade7');
  const memWatch = args.includes('--mem');
  const END = START + days * 86_400;
  if (START < DATA_DISCIPLINE_TS || DEV_MIN_DATA_TS < DATA_DISCIPLINE_TS) throw new Error('data discipline: real data only ts ≥ 1788566400');

  // the live worker shares data/liquidityos.db: read it only; the run's rows go to a scratch DB
  const hist = new Database('data/liquidityos.db', { readonly: true, fileMustExist: true });
  const scratch = join(tmpdir(), `${RUN}-${process.pid}.db`);
  const db = new Database(scratch);
  db.pragma('journal_mode = WAL');
  migrate(db);
  cleanup(db);

  const src = new HistoricalPortfolioSource(hist, { ...AGENT_SOURCE_SERIES, now: START, minDataTs: DEV_MIN_DATA_TS });
  const real = createEarnPolicyEngine();
  const engineMs: number[] = [];
  const engine: EarnPolicyEngine = {
    ...real,
    enginePolicy: (snap) => {
      const t0 = performance.now();
      const out = real.enginePolicy(snap);
      engineMs.push(performance.now() - t0);
      return out;
    },
  };
  const logs: string[] = [];
  const loop = AgentLoop.create({
    db,
    source: src.base,
    runId: RUN,
    mode: 'replay-tune',
    label: 'agent-mode engine smoke (deleted afterwards)',
    params: DEFAULT_PARAMS,
    policy: DEFAULT_POLICY,
    decider: { provider: new StubProvider(), anonymize: true },
    earning: { params: DEFAULT_EARN_PARAMS, source: src, decider: 'engine', policyEngine: engine },
    hooks: { log: (m) => logs.push(m) },
  });

  const hourly: number[] = [];
  const checks: number[] = [];
  const triggeredChecks: number[] = [];
  const out: CycleSummary[] = [];
  const t0 = performance.now();
  try {
    for (let t = START; t <= END; t += 300) {
      const s0 = performance.now();
      const c = await loop.stepTo(t);
      const ms = performance.now() - s0;
      const onGrid = (t - START) % 3600 === 0;
      if (onGrid) hourly.push(ms);
      else if (c && c.agent?.kind === 'session') triggeredChecks.push(ms);
      else checks.push(ms);
      if (c) out.push(c);
      if (onGrid && (t - START) % (6 * 3600) === 0) process.stdout.write(`  ${new Date(t * 1000).toISOString()} cycles=${loop.cycleCount} ${((performance.now() - t0) / 1000).toFixed(0)} s\n`);
      if (onGrid && memWatch && (t - START) % (2 * 3600) === 0) {
        const m = process.memoryUsage();
        const gb = (x: number) => (x / 2 ** 30).toFixed(2);
        process.stdout.write(`  mem ${new Date(t * 1000).toISOString()} rss ${gb(m.rss)} GB heap ${gb(m.heapUsed)} GB external ${gb(m.external)} GB arrayBuffers ${gb(m.arrayBuffers)} GB\n`);
        if (m.rss > MEM_ABORT_BYTES) throw new Error(`memory guard: rss ${gb(m.rss)} GB > ${gb(MEM_ABORT_BYTES)} GB`);
      }
    }
    const runMs = performance.now() - t0;
    const g0 = performance.now();
    const g1 = await loop.gradeUntil(END + 86_400);
    const g7 = grade7 ? await loop.gradeUntil(END + 7 * 86_400) : 0;
    const gradeMs = performance.now() - g0;
    const rep = loop.report();
    const rows = db.prepare('SELECT seq, ts, decision_json, action, chosen, evaluation_json FROM cycles WHERE run_id = ? ORDER BY seq').all(RUN) as Array<{ seq: number; ts: number; decision_json: string; action: string; chosen: string; evaluation_json: string }>;
    const choiceIds: Record<string, number> = {};
    for (const r of rows) {
      const d = JSON.parse(r.decision_json) as { kind: string };
      if (d.kind === 'rule-fire') continue;
      const id = (JSON.parse(r.evaluation_json) as { id?: string }).id ?? '?';
      choiceIds[id] = (choiceIds[id] ?? 0) + 1;
    }
    const sessions = rows.filter((r) => JSON.parse(r.decision_json).kind === 'session');
    const fires = rows.filter((r) => JSON.parse(r.decision_json).kind === 'rule-fire');
    const grades = db.prepare('SELECT cycle_id, json FROM grades WHERE run_id = ?').all(RUN) as Array<{ cycle_id: string; json: string }>;
    const gj = grades.map((g) => JSON.parse(g.json) as { day: number; kind: string; chosenRel: number; engineRel: number; holdRel: number; deviationValue: number; regret: number });
    const fin = rep.agent?.final;
    const led = loop.portfolioLedgerState();
    console.log(`\nSMOKE agent-mode decider=engine ${new Date(START * 1000).toISOString()} → ${new Date(END * 1000).toISOString()} (${days} d, data floor ${new Date(DEV_MIN_DATA_TS * 1000).toISOString().slice(0, 10)})`);
    console.log(`wall: run ${f2(runMs / 1000)} s, grading ${f2(gradeMs / 1000)} s (d1 ${g1}, d7 ${g7})`);
    console.log(`hourly cycle ms: n=${hourly.length} median ${f2(pct(hourly, 0.5))} p90 ${f2(pct(hourly, 0.9))} max ${f2(Math.max(...hourly))}; engine policy ms: median ${f2(pct(engineMs, 0.5))} p90 ${f2(pct(engineMs, 0.9))} (n=${engineMs.length})`);
    console.log(`5-min check ms: n=${checks.length} median ${f2(pct(checks, 0.5))} p90 ${f2(pct(checks, 0.9))} max ${f2(Math.max(...checks))}; triggered checks n=${triggeredChecks.length} median ${f2(pct(triggeredChecks, 0.5))}`);
    console.log(`cycles ${rep.cycles} (executed ${rep.executed}, triggered ${rep.triggered}); sessions ${rep.agent?.sessions}; by trigger ${JSON.stringify(rep.agent?.sessionsByTrigger)}`);
    console.log(`decisions ${JSON.stringify(rep.agent?.decisions)}; engine choices (cycles+sessions) ${JSON.stringify(choiceIds)}`);
    console.log(`rule fires ${fires.length} (blocked ${rep.agent?.firesBlocked}); co-sign required ${rep.agent?.cosignRequired}; switches ${rep.agent?.switches}`);
    for (const s of sessions.slice(0, 40)) {
      const d = JSON.parse(s.decision_json);
      console.log(`  S ${new Date(s.ts * 1000).toISOString().slice(5, 16)} ${d.trigger.join('|').padEnd(28)} engine=${d.engineChoice.padEnd(24)} → ${s.action} ${s.chosen}${d.memory.renewed ? ' (rule renewed)' : ''}`);
    }
    for (const fr of fires.slice(0, 20)) {
      const d = JSON.parse(fr.decision_json);
      console.log(`  F ${new Date(fr.ts * 1000).toISOString().slice(5, 16)} ${d.rule.id} ${d.action} ${fr.action} cost $${f2(JSON.parse(fr.evaluation_json).costUsd)}`);
    }
    if (fin) {
      console.log(`NAV $${f2(fin.navUsd)} vs hold $${f2(fin.holdNavUsd)} (${f2(fin.excessVsHoldUsd)}) vs unmanaged $${f2(fin.unmanagedNavUsd)} (${f2(fin.excessVsUnmanagedUsd)})`);
      console.log(`attribution (lifetime, USD at end prices): fees ${f2(fin.feesUsd)} incentives ${f2(fin.incentivesUsd)} staking ${f2(fin.stakingUsd)} costs −${f2(fin.costsUsd)}; unmanaged fees ${f2(fin.unmanagedFeesUsd)}; positions ${JSON.stringify(fin.positions)}`);
    }
    if (led?.earnedByPool) console.log(`earned by pool (tokens): ${JSON.stringify(led.earnedByPool)}`);
    const byKind = (k: string, day: number) => gj.filter((g) => g.kind === k && g.day === day);
    for (const day of [1, 7]) {
      for (const k of ['session', 'rule-fire']) {
        const xs = byKind(k, day);
        if (!xs.length) continue;
        const m = (f: (g: (typeof xs)[number]) => number) => xs.reduce((a, g) => a + f(g), 0) / xs.length;
        console.log(`grades d${day} ${k}: n=${xs.length} mean chosen ${f2(m((g) => g.chosenRel))} engine ${f2(m((g) => g.engineRel))} hold ${f2(m((g) => g.holdRel))} deviation ${f2(m((g) => g.deviationValue))} regret ${f2(m((g) => g.regret))}`);
      }
    }
    const notable = logs.filter((l) => !/blocked \(REJECT:COOLDOWN\)/.test(l));
    console.log(`log lines ${logs.length} (${notable.length} other than cooldown blocks); first: ${notable.slice(0, 6).join(' | ')}`);
  } finally {
    cleanup(db);
    console.log(`cleanup: ${remaining(db)} rows of ${RUN} left in the scratch DB; removing ${scratch}`);
    db.close();
    hist.close();
    for (const f of [scratch, `${scratch}-wal`, `${scratch}-shm`]) rmSync(f, { force: true });
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
