import { AccountId, Client, Hbar, PrivateKey } from '@hiero-ledger/sdk';
import { env, ownerEnv, requireEnv } from '../config/env.ts';

/** Agent client: operator = hot account, signer = agent key. Used by the executor only. */
export function agentClient(): { client: Client; hotId: AccountId; agentKey: PrivateKey } {
  const { HOT_ID, AGENT_KEY } = requireEnv('HOT_ID', 'AGENT_KEY');
  const agentKey = PrivateKey.fromStringECDSA(AGENT_KEY);
  const hotId = AccountId.fromString(HOT_ID);
  const client = Client.forTestnet().setOperator(hotId, agentKey);
  client.setDefaultMaxTransactionFee(new Hbar(10));
  return { client, hotId, agentKey };
}

/** Owner client (Portal account). Only for setup and co-sign scripts — never the worker. */
export function ownerClient(): { client: Client; ownerId: AccountId; ownerKey: PrivateKey } {
  const { OPERATOR_ID, OPERATOR_KEY } = ownerEnv();
  const ownerKey = OPERATOR_KEY.startsWith('30') && OPERATOR_KEY.length > 70 ? PrivateKey.fromStringDer(OPERATOR_KEY) : PrivateKey.fromStringECDSA(OPERATOR_KEY);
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
