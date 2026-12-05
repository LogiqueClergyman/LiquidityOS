/**
 * HTS token risk metadata (research/08 §5): keys, custom fees, supply, pause/freeze defaults. Read-only.
 *   npx tsx scripts/research/pools08/tokens.ts
 * Output: data/cache/pools08/tokens.json
 */
import { iso, mirrorGet, saveJson, NOW } from './lib08.ts';

const MAINNET_TOKENS: Record<string, string> = {
  USDC: '0.0.456858',
  WHBAR: '0.0.1456986',
  HBARX: '0.0.834116',
  USDT0: '0.0.10282787',
  'USDC.axl': '0.0.10285486',
  SAUCE: '0.0.731861',
  XSAUCE: '0.0.1460200',
  'HTS-WETH': '0.0.9770617',
  'HTS-WBTC': '0.0.10082597',
  DOVU: '0.0.3716059',
  PACK: '0.0.4794920',
  BONZO: '0.0.8279134',
  TRUST: '0.0.10607411',
  JAM: '0.0.127877',
  'USDC[hts]': '0.0.1055459',
  'USDT[hts]': '0.0.1055472',
  HCHF: '0.0.6070123',
};
const TESTNET_TOKENS: Record<string, string> = {
  USDC: '0.0.5449',
  WHBAR: '0.0.15058',
  SAUCE: '0.0.1183558',
  XSAUCE: '0.0.1418651',
  HBARX: '0.0.2231533',
  DAI: '0.0.5529',
  KARATE: '0.0.3772909',
  HCHF: '0.0.4360532',
};

function keyType(k: any): string | null {
  if (!k) return null;
  return k._type ?? 'present';
}

async function info(net: 'mainnet' | 'testnet', id: string) {
  const t = await mirrorGet(net, `/tokens/${id}`);
  return {
    id,
    name: t.name,
    symbol: t.symbol,
    decimals: Number(t.decimals),
    type: t.type,
    created: iso(Math.floor(Number(t.created_timestamp))),
    treasury: t.treasury_account_id,
    supplyType: t.supply_type,
    totalSupply: t.total_supply,
    maxSupply: t.max_supply,
    adminKey: keyType(t.admin_key),
    freezeKey: keyType(t.freeze_key),
    kycKey: keyType(t.kyc_key),
    pauseKey: keyType(t.pause_key),
    supplyKey: keyType(t.supply_key),
    wipeKey: keyType(t.wipe_key),
    feeScheduleKey: keyType(t.fee_schedule_key),
    metadataKey: keyType(t.metadata_key),
    freezeDefault: t.freeze_default,
    pauseStatus: t.pause_status,
    deleted: t.deleted,
    customFees: {
      fixed: (t.custom_fees?.fixed_fees ?? []).length,
      fractional: (t.custom_fees?.fractional_fees ?? []).length,
      royalty: (t.custom_fees?.royalty_fees ?? []).length,
      raw: t.custom_fees,
    },
    memo: t.memo,
  };
}

async function main() {
  const out: any = { generatedAt: iso(NOW), mainnet: {}, testnet: {} };
  for (const [sym, id] of Object.entries(MAINNET_TOKENS)) {
    out.mainnet[sym] = await info('mainnet', id);
    const r = out.mainnet[sym];
    console.log(`mainnet ${sym} ${id} admin=${r.adminKey} freeze=${r.freezeKey} kyc=${r.kycKey} pause=${r.pauseKey} supply=${r.supplyKey} wipe=${r.wipeKey} feeSched=${r.feeScheduleKey} fees=${JSON.stringify([r.customFees.fixed, r.customFees.fractional])} paused=${r.pauseStatus} freezeDefault=${r.freezeDefault} treasury=${r.treasury}`);
  }
  for (const [sym, id] of Object.entries(TESTNET_TOKENS)) {
    out.testnet[sym] = await info('testnet', id);
    const r = out.testnet[sym];
    console.log(`testnet ${sym} ${id} admin=${r.adminKey} freeze=${r.freezeKey} kyc=${r.kycKey} pause=${r.pauseKey} supply=${r.supplyKey} fees=${JSON.stringify([r.customFees.fixed, r.customFees.fractional])} treasury=${r.treasury} supply=${r.totalSupply}`);
  }
  saveJson('tokens.json', out);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
