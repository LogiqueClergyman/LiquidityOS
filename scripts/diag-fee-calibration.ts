/**
 * Fee-calibration scalar on TUNE (read-only): runs feeCalibrationScan (±5% $2,000 centred range held for
 * the 24 h engine horizon at every TUNE hour; engine fee formula on the realized path vs per-swap fees)
 * and the decision rule, for the given liquidity model(s). Never touches TEST.
 *   npx tsx scripts/diag-fee-calibration.ts [models=moneyness,effective,tick-buckets] [widths=0.05]
 */
import Database from 'better-sqlite3';
import type { HistoricalLiquidityModel } from '../src/data/source.ts';
import { decideFeeCalibration, feeCalibrationScan } from '../src/replay/tune.ts';
import { replayWindows } from '../src/replay/windows.ts';

const models = (process.argv[2] ?? 'moneyness,effective,tick-buckets').split(',') as HistoricalLiquidityModel[];
const widths = (process.argv[3] ?? '0.05').split(',').map(Number);
const db = new Database('data/liquidityos.db', { readonly: true });
const tune = replayWindows(db as never).tune;
for (const m of models) {
  for (const w of widths) {
    const t0 = performance.now();
    const scan = feeCalibrationScan(db as never, tune, { liquidityModel: m, widthPct: w });
    const d = decideFeeCalibration(scan);
    console.log(`${m} ±${w * 100}%: ${scan.hours} decision hours × ${scan.horizonSec! / 3600} h; modeled $${scan.modeledUsd.toFixed(0)} realized $${scan.realizedUsd.toFixed(0)} → ratio ${scan.ratio.toFixed(3)}; weekly ${scan.weekly.map((x) => `${x.ratio.toFixed(2)}(${x.hours}h)`).join(' ')}; volume check ${scan.volumeRatio.toFixed(4)} (${((performance.now() - t0) / 1000).toFixed(0)} s)`);
    console.log(`  decision: ${d.reason}`);
  }
}
