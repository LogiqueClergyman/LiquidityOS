import { AccountId, Client, Hbar, PrivateKey } from '@hiero-ledger/sdk';
import { env, ownerEnv, requireEnv } from '../config/env.ts';
import { parseOperatorKey } from '../config/owner-signing.ts';

/** Agent client: operator = hot account, signer = agent key. Used by the executor only. */
export function agentClient(): { client: Client; hotId: AccountId; agentKey: PrivateKey } {
  const { HOT_ID, AGENT_KEY } = requireEnv('HOT_ID', 'AGENT_KEY');
  const agentKey = PrivateKey.fromStringECDSA(AGENT_KEY);
  const hotId = AccountId.fromString(HOT_ID);
  const client = Client.forTestnet().setOperator(hotId, agentKey);
  client.setDefaultMaxTransactionFee(new Hbar(10));
  return { client, hotId, agentKey };
}

/** Owner client (Portal account). For setup and co-sign scripts; the worker loads the owner key only in
 *  OWNER_SIGNING=auto (testnet-only, src/config/owner-signing.ts). */
export function ownerClient(): { client: Client; ownerId: AccountId; ownerKey: PrivateKey } {
  const { OPERATOR_ID, OPERATOR_KEY } = ownerEnv();
  const ownerKey = parseOperatorKey(OPERATOR_KEY);
  const ownerId = AccountId.fromString(OPERATOR_ID);
  const client = Client.forTestnet().setOperator(ownerId, ownerKey);
  // SDK 2.91 validates via Long.toInt(): values above ~21.47 HBAR overflow int32 and are rejected.
  client.setDefaultMaxTransactionFee(new Hbar(20));
  return { client, ownerId, ownerKey };
}

export function hashscanTx(txId: string): string {
  return `https://hashscan.io/${env().HEDERA_NETWORK}/transaction/${txId}`;
}
export function hashscanAccount(id: string): string {
  return `https://hashscan.io/${env().HEDERA_NETWORK}/account/${id}`;
}
export function hashscanTopic(id: string): string {
  return `https://hashscan.io/${env().HEDERA_NETWORK}/topic/${id}`;
}
