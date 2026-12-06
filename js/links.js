// Links: repository, HashScan (testnet) and in-app routes. All in-app links are hash routes (relative).
import { mirrorTxId } from './fmt.js';

export const REPO_URL = 'https://github.com/LogiqueClergyman/LiquidityOS';
export const DEFAULT_TOPIC = '0.0.11735401';
export const HASHSCAN = 'https://hashscan.io/testnet';

const ENTITY = /^\d+\.\d+\.\d+$/;
const base = (explorerBase) => (typeof explorerBase === 'string' && /^https:\/\/[^\s"'<>]+$/.test(explorerBase) ? explorerBase.replace(/\/+$/, '') : HASHSCAN);

export const topicUrl = (id, explorerBase) => (id && ENTITY.test(id) ? `${base(explorerBase)}/topic/${id}` : null);
export const accountUrl = (id, explorerBase) => (id && ENTITY.test(id) ? `${base(explorerBase)}/account/${id}` : null);
export function txUrl(txId, explorerBase) {
  const m = mirrorTxId(txId);
  return m ? `${base(explorerBase)}/transaction/${m}` : null;
}

export const runHref = (runId, session = null) => `#/runs/${encodeURIComponent(runId)}${session !== null && session !== undefined ? `/${session}` : ''}`;
export const compareHref = (windowKey) => `#/compare${windowKey ? `/${encodeURIComponent(windowKey)}` : ''}`;
