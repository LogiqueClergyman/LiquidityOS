/**
 * Export the site data for the web app: app/data/index.json + app/data/runs/<runId>.json (src/export/contract.ts).
 *
 *   npx tsx scripts/export-data.ts [--out app/data] [--verified 26:27/27,25:28/28]
 *
 * Read-only on the DB (opens it read-only). Rewrites the output directory's runs/ (stale run files removed).
 */
import Database from 'better-sqlite3';
import { execSync } from 'node:child_process';
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ROOT } from '../src/config/env.ts';
import { buildSiteData } from '../src/export/site-data.ts';
import { withStatementCache } from '../src/store/db.ts';

function flag(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const out = resolve(ROOT, flag('out') ?? 'app/data');
const verified: Record<number, string> = {};
for (const part of (flag('verified') ?? '44:30/30,43:26/26,37:26/26,26:27/27,25:28/28').split(',').filter(Boolean)) {
  const [seq, v] = part.split(':');
  if (seq && v) verified[Number(seq)] = v;
}
let gitCommit: string | null = null;
try {
  gitCommit = execSync('git rev-parse --short HEAD', { cwd: ROOT, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
} catch {
  gitCommit = null;
}
const db = withStatementCache(new Database(resolve(ROOT, 'data', 'liquidityos.db'), { readonly: true, fileMustExist: true }));
db.pragma('busy_timeout = 30000');
const { index, details } = buildSiteData(db, { gitCommit, verified });
mkdirSync(resolve(out, 'runs'), { recursive: true });
const keep = new Set(details.map((d) => `${d.summary.runId}.json`));
for (const f of readdirSync(resolve(out, 'runs'))) if (f.endsWith('.json') && !keep.has(f)) rmSync(resolve(out, 'runs', f));
let bytes = 0;
for (const d of details) {
  const s = JSON.stringify(d);
  bytes += s.length;
  writeFileSync(resolve(out, 'runs', `${d.summary.runId}.json`), s);
}
const idx = JSON.stringify(index, null, 1);
writeFileSync(resolve(out, 'index.json'), idx);
db.close();
console.log(`exported ${index.runs.length} runs (${index.runs.filter((r) => r.kind === 'live').length} live), ${index.models.length} models, ${index.live?.receipts.length ?? 0} receipts → ${out} (${((bytes + idx.length) / 1024).toFixed(0)} KiB)`);
for (const r of index.runs) console.log(`  ${r.kind.padEnd(6)} ${r.window.padEnd(10)} ${r.model.padEnd(42)} p${r.pass} vs hold ${r.excessVsHoldUsd.toFixed(2).padStart(8)} sessions ${String(r.sessions).padStart(3)} ${r.runId}`);
