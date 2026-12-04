/**
 * Network constants. Every value here was verified read-only on 2026-12-04/05
 * (see INTEGRATION_STATUS.md and the probe script). Hedera IDs are "shard.realm.num".
 */

export interface TokenRef {
  id: string;
  evm: string; // long-zero address used in ABI arguments
  symbol: string;
  decimals: number;
}

export const TESTNET = {
  name: 'testnet' as const,
  chainId: 296,
  mirror: 'https://testnet.mirrornode.hedera.com',
  jsonRpc: 'https://testnet.hashio.io/api',
  saucerRest: 'https://test-api.saucerswap.finance',
  hashscan: 'https://hashscan.io/testnet',
  tokens: {
    USDC: { id: '0.0.5449', evm: '0x0000000000000000000000000000000000001549', symbol: 'USDC', decimals: 6 },
    WHBAR: { id: '0.0.15058', evm: '0x0000000000000000000000000000000000003ad2', symbol: 'WHBAR', decimals: 8 },
  } satisfies Record<string, TokenRef>,
  /** WHBAR *contract*. Never call it, never approve it (SaucerSwap WHBAR advisory). */
  whbarContractForbidden: '0.0.15057',
  saucer: {
    v2: {
      pool: { id: '0.0.9283328', evm: '0x914b98992d7ed602d1f5d9084ece8160fc0e741a', restId: 91, fee: 3000 },
      factory: '0.0.1197038',
      positionManager: '0.0.1308184',
      lpNft: '0.0.1310436',
      swapRouter: '0.0.1414040',
      quoterV2: '0.0.1390002',
    },
    v1: {
      pair: { id: '0.0.2661044', evm: '0x87664e55d9606657f049139ff654390a72657667', restId: 3 },
      lpToken: '0.0.2661045',
      router: '0.0.19264',
      factory: '0.0.9959',
    },
  },
  oracle: {
    /** Chainlink HBAR/USD aggregator on Hedera testnet (latestRoundData, 8 decimals). */
    chainlinkHbarUsd: '0x59bc155eb6c6c415fe43255af66ecf0523c92b4a',
  },
} as const;

/** Mainnet is READ-ONLY: it supplies the market signal for the paper book. */
export const MAINNET = {
  name: 'mainnet' as const,
  chainId: 295,
  mirror: 'https://mainnet-public.mirrornode.hedera.com',
  jsonRpc: 'https://mainnet.hashio.io/api',
  saucerRest: 'https://api.saucerswap.finance',
  hashscan: 'https://hashscan.io/mainnet',
  tokens: {
    USDC: { id: '0.0.456858', evm: '0x000000000000000000000000000000000006f89a', symbol: 'USDC', decimals: 6 },
    WHBAR: { id: '0.0.1456986', evm: '0x0000000000000000000000000000000000163b5a', symbol: 'WHBAR', decimals: 8 },
  } satisfies Record<string, TokenRef>,
  saucer: {
    v2: {
      /** Signal pool: USDC/WHBAR 0.15%, tick spacing 30, LP share 75% (feeProtocol 0x44). */
      pool: { id: '0.0.3964804', evm: '0xc5b707348da504e9be1bd4e21525459830e7b11d', restId: 9, fee: 1500 },
    },
    v1: {
      pair: { id: '0.0.1462797', restId: 160 },
    },
  },
} as const;

export type NetworkName = 'testnet' | 'mainnet';
export const NETWORKS = { testnet: TESTNET, mainnet: MAINNET } as const;

/** Uniswap-v3-style event topic for Swap(address,address,int256,int256,uint160,uint128,int24). */
export const SWAP_TOPIC0 = '0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67';
